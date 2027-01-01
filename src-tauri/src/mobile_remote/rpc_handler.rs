//! Typed workbench, ACP, diff/checkpoint, PTY, quick-launch, and read-only overview RPC handler (R3–R10).

use std::collections::HashSet;
use std::sync::Arc;

use mobile_protocol::{
    sanitize_notification_text, AcpHunkRevertOutcomePayload, AcpReplyMarker, AcpRevertOutcomePayload,
    AcpSessionSummary, AcpUndoOutcomePayload, ActionAckPayload, AuditEventKind, AuditOutcome,
    BatchPermissionDecision, BatchPermissionItemResult, BatchPermissionItemStatus,
    DevicePermission, ElicitationAction, ErrorCode, HostStatusPayload, LaunchCatalogPayload,
    OverviewSnapshotPayload, PtyWidthOwner, RemoteAcpAttachment, RemoteAcpForkPrompt,
    RemoteGitMergeMode, RemoteLaunchInteraction, RemoteLaunchMode, RemoteLaunchRequest,
    RemoteNotifyChannelStatus, RemotePermissionProfile, RemotePromptDocument, RemotePromptSummary,
    RewindTarget, RpcErrorPayload, RpcRequest, RpcResponse, RpcResult, SubscribeResult,
    TransportKind, WorkbenchSnapshotPayload, WorkbenchSummaryPayload, FEATURE_ATTACHMENT_UPLOAD,
    FEATURE_PUSH_PREFERENCES, FEATURE_REPLY_MARKER, MAX_MESSAGE_ATTACHMENTS, PROTOCOL_NAME,
};
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::acp::checkpoint::AcpHunkRange;
use crate::acp::queue::{GuidePrompt, QueueOp, QueuedAttachment};
use crate::acp::{AcpAttachment, AcpUploadRef};
use crate::adapters::LaunchMode;
use crate::credentials::{AppCredentialStore, CredentialStore};
use crate::database::Database;
use crate::history::HistoryFilter;
use crate::mobile_remote::attachments;
use crate::mobile_remote::attention::{
    build_remote_project_host_map, collect_live_attention_with_db, resolve_pty_remote_host,
    RemoteProjectHostMap,
};
use crate::mobile_remote::events::{
    strip_desktop_only,
    acp_catch_up, publish_acp_worktree_changed, publish_permission_profile_changed,
    publish_session_meta_updated,
};
use crate::mobile_remote::git_bridge::{self, GitMergeMode};
use crate::mobile_remote::notify::{redact_url_for_error, send_test_channel};
use crate::mobile_remote::storage::{
    get_device, get_session_meta, list_notify_channels, load_all_session_meta, load_config,
    load_session_permission_profile, record_audit, save_session_permission_profile,
    set_session_archived, set_session_custom_title, unix_now_secs, RemoteSessionMeta,
};
use crate::mobile_remote::webpush;
use crate::mobile_remote::workspace_bridge;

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
    if let RpcRequest::NotifyChannelTest { channel_id } = request {
        return match handle_notify_channel_test(&ctx, &channel_id).await {
            Ok(response) => RpcResult::Ok { data: response },
            Err(error) => RpcResult::Err { error },
        };
    }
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
            focused_session_id,
            summary_only,
        } => handle_subscribe(
            ctx,
            acp_cursors,
            pty_offsets,
            focused_session_id.as_deref(),
            summary_only,
        ),
        RpcRequest::SetFocusSession { session_id } => Ok(RpcResponse::ActionAck(simple_ack(
            true,
            false,
            session_id,
        ))),
        RpcRequest::WorkbenchSnapshot => handle_workbench_snapshot(ctx),
        RpcRequest::WorkbenchSummary => handle_workbench_summary(ctx),
        RpcRequest::AttentionList => {
            let attn = collect_live_attention_with_db(Some(&ctx.db));
            Ok(RpcResponse::AttentionList {
                items: attn.items,
                secret_notices: attn.secret_notices,
            })
        }

        // --- ACP Read ---
        RpcRequest::AcpListSessions => {
            let meta_map = load_all_session_meta(&ctx.db);
            let sessions = crate::acp::list()
                .into_iter()
                .filter_map(|s| serialize_acp_session_with_meta(&ctx.db, &s, meta_map.get(&s.id)))
                .collect();
            Ok(RpcResponse::AcpSessions { sessions })
        }
        RpcRequest::AcpGetSnapshot {
            session_id,
            tail_limit,
            before_seq,
        } => {
            let mut snap = crate::acp::snapshot(&session_id).map_err(map_session_error)?;
            let total_items = snap.timeline.len();
            let end = before_seq
                .map(|idx| usize::try_from(idx).unwrap_or(total_items).min(total_items))
                .unwrap_or(total_items);
            let start = tail_limit
                .filter(|&limit| limit > 0)
                .map(|limit| end.saturating_sub(limit))
                .unwrap_or(0);
            if start > 0 || end < total_items {
                snap.timeline = snap.timeline[start..end].to_vec();
            }
            let has_more_history = start > 0;
            let oldest_seq = has_more_history.then_some(start as u64);
            let meta = get_session_meta(&ctx.db, &session_id);
            let value = serialize_acp_session_with_meta(&ctx.db, &snap, meta.as_ref())
                .ok_or_else(|| RpcErrorPayload::new(ErrorCode::InternalError, "序列化会话快照失败"))?;
            Ok(RpcResponse::AcpSnapshot {
                session: value,
                has_more_history,
                oldest_seq,
                total_items: Some(total_items),
            })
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
        RpcRequest::AcpGetWorktreeFileDiff {
            session_id,
            path,
            review_scope,
        } => {
            let diff =
                crate::acp::worktree_file_diff(&session_id, &path).map_err(map_session_error)?;
            let review_diff = review_scope
                .as_deref()
                .map(str::trim)
                .filter(|scope| !scope.is_empty())
                .and_then(|scope| crate::acp::review_file_diff(&session_id, scope, &path).ok())
                .and_then(|review| serde_json::to_value(review).ok());
            Ok(RpcResponse::AcpWorktreeFileDiff {
                diff: to_json(&diff)?,
                review_diff,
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
        RpcRequest::AcpSubagentHistory {
            session_id,
            child_session_id,
            offset,
            limit,
        } => {
            let history = crate::acp::load_subagent_history(
                &session_id,
                &child_session_id,
                offset,
                limit,
            )
            .map_err(map_session_error)?;
            Ok(RpcResponse::AcpSubagentHistory(to_json(&history)?))
        }

        // --- ACP Control ---
        RpcRequest::AcpSendPrompt {
            session_id,
            text,
            attachments,
        } => {
            let prepared = prepare_attachments(ctx, &attachments)?;
            send_with_uploads(&session_id, &prepared.uploads, || {
                crate::acp::prompt_with(&session_id, &text, &prepared.mapped, None)
            })?;
            Ok(RpcResponse::ActionAck(simple_ack(true, false, None)))
        }
        RpcRequest::AcpStopTurn { session_id } => {
            crate::acp::cancel(&session_id).map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(simple_ack(true, false, None)))
        }
        RpcRequest::AcpForceStop { session_id, turn_id } => {
            crate::acp::force_stop(&session_id, turn_id.as_deref()).map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(simple_ack(true, false, None)))
        }
        RpcRequest::AcpSetMode {
            session_id,
            mode_id,
        } => {
            crate::acp::set_mode(&session_id, &mode_id).map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(simple_ack(true, false, None)))
        }
        RpcRequest::AcpSetConfig {
            session_id,
            config_id,
            value,
        } => {
            crate::acp::set_config(&session_id, &config_id, &value).map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(simple_ack(true, false, None)))
        }
        RpcRequest::AcpCancelWorkItem {
            session_id,
            kind,
            target,
            subagent,
        } => {
            crate::acp::cancel_work_item(&session_id, &kind, &target, subagent.as_deref())
                .map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(simple_ack(true, false, None)))
        }
        RpcRequest::AcpKillTerminal {
            session_id,
            terminal_id,
        } => {
            crate::acp::kill_terminal(&session_id, &terminal_id).map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(simple_ack(true, false, None)))
        }
        RpcRequest::AcpReconnect { session_id } => {
            let snap = crate::acp::reconnect(&session_id).map_err(map_session_error)?;
            let total_items = snap.timeline.len();
            Ok(RpcResponse::AcpSnapshot {
                session: session_json(&snap)?,
                has_more_history: false,
                oldest_seq: None,
                total_items: Some(total_items),
            })
        }
        RpcRequest::AcpResumeSession { session_id } => {
            let snap =
                crate::acp::resume_after_reconnect(&session_id).map_err(map_session_error)?;
            let total_items = snap.timeline.len();
            Ok(RpcResponse::AcpSnapshot {
                session: session_json(&snap)?,
                has_more_history: false,
                oldest_seq: None,
                total_items: Some(total_items),
            })
        }
        RpcRequest::AcpClose { session_id } => {
            crate::workbench_restore::close_conversation(&ctx.db, &session_id)
                .map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(simple_ack(true, false, None)))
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
            // Defense-in-depth read-only & atomic high-risk pre-check BEFORE settling ANY item,
            // so a read-only device or tampered persistent option can never partially settle.
            ensure_control_permission(ctx, &session_id, "acp_respond_batch_permission")?;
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
            let ack = execute_batch_permission_decisions(
                decisions,
                || crate::acp::snapshot(&session_id).is_ok(),
                |request_id, opt| crate::acp::respond_permission(&session_id, request_id, opt),
            );
            let all_failed = ack
                .batch_results
                .as_ref()
                .is_some_and(|items| {
                    !items.is_empty()
                        && items
                            .iter()
                            .all(|r| r.status == BatchPermissionItemStatus::Failed)
                });
            if all_failed {
                let _ = record_audit(
                    &ctx.db,
                    AuditEventKind::ApprovalSubmitted,
                    AuditOutcome::Failed,
                    Some(&ctx.device_id),
                    Some(&ctx.device_name),
                    Some(ctx.transport),
                    Some("acp_respond_batch_permission"),
                    Some(&session_id),
                    None,
                );
            } else {
                audit_allowed(
                    ctx,
                    AuditEventKind::ApprovalSubmitted,
                    "acp_respond_batch_permission",
                    Some(&session_id),
                );
            }
            Ok(RpcResponse::ActionAck(ack))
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
            action,
            text,
            attachments,
        } => {
            let PreparedAttachments { mapped, labels, uploads } = prepare_attachments(ctx, &attachments)?;
            let op = match action {
                Some(action) => QueueOp::Guide {
                    turn_id: action.turn_id,
                    interrupt: action.interrupt,
                    prompt: GuidePrompt::Draft { text, attachments: mapped, labels },
                },
                None => QueueOp::Add { text, attachments: mapped, labels, immediate: false },
            };
            send_with_uploads(&session_id, &uploads, || crate::acp::queue(&session_id, op))?;
            Ok(RpcResponse::ActionAck(simple_ack(true, false, None)))
        }
        RpcRequest::AcpAttachmentUpload {
            upload_id,
            name,
            mime_type,
            total_bytes,
            offset,
            data_base64,
        } => {
            let progress = attachments::store()?.append(
                &ctx.device_id,
                &attachments::Chunk {
                    upload_id: &upload_id,
                    name: &name,
                    mime_type: &mime_type,
                    total_bytes,
                    offset,
                    data_base64: &data_base64,
                },
                unix_now_secs(),
            )?;
            if progress.complete {
                audit_allowed(ctx, AuditEventKind::ApprovalSubmitted, "acp_attachment_upload", None);
            }
            Ok(RpcResponse::AcpAttachmentUpload(progress))
        }
        RpcRequest::AcpAttachmentDiscard { upload_id } => {
            let removed = attachments::store()?.discard(&ctx.device_id, &upload_id)?;
            Ok(RpcResponse::ActionAck(simple_ack(removed, !removed, None)))
        }
        RpcRequest::AcpQueueUpdate {
            session_id,
            item_id,
            text,
        } => {
            crate::acp::queue(&session_id, QueueOp::Update { id: item_id, text })
                .map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(simple_ack(true, false, None)))
        }
        RpcRequest::AcpQueueRemove {
            session_id,
            item_id,
        } => {
            crate::acp::queue(&session_id, QueueOp::Remove { id: item_id })
                .map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(simple_ack(true, false, None)))
        }
        RpcRequest::AcpQueueSetPaused { session_id, paused } => {
            let op = if paused { QueueOp::Pause } else { QueueOp::Resume };
            crate::acp::queue(&session_id, op).map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(simple_ack(true, false, None)))
        }
        RpcRequest::AcpQueueSendNow {
            session_id,
            action,
            item_id,
        } => {
            let op = match action {
                Some(action) => QueueOp::Guide {
                    turn_id: action.turn_id,
                    interrupt: action.interrupt,
                    prompt: GuidePrompt::Queued { id: item_id },
                },
                None => QueueOp::SendNow { id: item_id },
            };
            crate::acp::queue(&session_id, op).map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(simple_ack(true, false, None)))
        }
        RpcRequest::AcpQueueReorder {
            session_id,
            item_id,
            delta,
        } => {
            crate::acp::queue(&session_id, QueueOp::Move { id: item_id, delta })
                .map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(simple_ack(true, false, None)))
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
            Ok(RpcResponse::ActionAck(simple_ack(
                true,
                false,
                Some(format!("auto_approve={enabled}")),
            )))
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
            Ok(RpcResponse::ActionAck(simple_ack(true, false, None)))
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
            let remote_id = crate::session_host::remote_session_id(&session_id);
            let remote_target_id = crate::session_host::list()
                .into_iter()
                .find(|item| item.id == session_id)
                .and_then(|item| item.project_id)
                .and_then(|id| id.strip_prefix("remote:").map(str::to_owned))
                .and_then(|project_id| {
                    crate::launch::resolve_remote_project_ref(&ctx.db, &project_id, false)
                        .ok()
                        .map(|resolved| resolved.target.id)
                });
            crate::session_host::close_with_cleanup(&session_id, || {
                if let (Some(remote_id), Some(target_id)) = (&remote_id, &remote_target_id) {
                    crate::launch::forget_remote_session(&ctx.db, target_id, remote_id)?;
                }
                crate::workbench_restore::forget(&ctx.db, &session_id)
            })
            .map_err(map_pty_error)?;
            Ok(RpcResponse::ActionAck(simple_ack(true, false, None)))
        }

        // --- Quick Launch, Resume & SSH Attach (R7) ---
        RpcRequest::LaunchCatalog => handle_launch_catalog(ctx),
        RpcRequest::ListDirectories { target_id, path } => {
            handle_list_directories(ctx, target_id.as_deref(), path.as_deref())
        }
        RpcRequest::WorktreeBasePreview {
            directory,
            base,
            task_text,
        } => handle_worktree_base_preview(ctx, &directory, base, task_text.as_deref()),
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

        // --- Read-Only Prompts (R5, R9) ---
        RpcRequest::PromptsList { query, limit } => handle_prompts_list(ctx, query, limit),
        RpcRequest::PromptsGet { id } => handle_prompts_get(ctx, &id),

        // --- Offline Notification Channels Status & Diagnostic Test (R6, R9, R11) ---
        RpcRequest::NotifyChannelsStatus => handle_notify_channels_status(ctx),
        RpcRequest::NotifyChannelTest { .. } => Err(RpcErrorPayload::new(
            ErrorCode::InternalError,
            "NotifyChannelTest must be dispatched asynchronously",
        )),

        // --- R2 Git Delivery ---
        RpcRequest::GitDeliveryStatus { session_id } => handle_git_delivery_status(&session_id),
        RpcRequest::GitStage {
            session_id,
            paths,
            unstage,
            expected_revision,
        } => handle_git_stage(ctx, &session_id, paths.as_deref(), unstage, expected_revision.as_deref()),
        RpcRequest::GitCommit {
            session_id,
            title,
            body,
            stage_all,
            expected_revision,
        } => handle_git_commit(ctx, &session_id, &title, body.as_deref(), stage_all, expected_revision.as_deref()),
        RpcRequest::GitPush {
            session_id,
            remote,
            set_upstream,
        } => handle_git_push(ctx, &session_id, remote.as_deref(), set_upstream),
        RpcRequest::GitMergeWorktree {
            session_id,
            mode,
            target_branch,
            keep_conflicts,
            squash_message,
        } => handle_git_merge_worktree(
            ctx,
            &session_id,
            mode,
            target_branch.as_deref(),
            keep_conflicts,
            squash_message.as_deref(),
        ),
        RpcRequest::GitCreatePr {
            session_id,
            title,
            body,
            base_branch,
            draft,
        } => handle_git_create_pr(
            ctx,
            &session_id,
            &title,
            body.as_deref(),
            base_branch.as_deref(),
            draft,
        ),

        // --- R3 Shared Read-Only Workspace Files ---
        RpcRequest::WorkspaceListTree {
            session_id,
            relative_path,
            show_hidden,
            query,
            limit,
        } => handle_workspace_list_tree(
            &session_id,
            relative_path.as_deref(),
            show_hidden,
            query.as_deref(),
            limit,
        ),
        RpcRequest::WorkspaceReadFile {
            session_id,
            relative_path,
            start_line,
            max_lines,
            max_bytes,
        } => handle_workspace_read_file(
            &session_id,
            &relative_path,
            start_line,
            max_lines,
            max_bytes,
        ),

        // --- R6 Session Maintenance ---
        RpcRequest::AcpCompact { session_id } => handle_acp_compact(ctx, &session_id),
        RpcRequest::AcpRenameSession { session_id, title } => {
            handle_acp_rename_session(ctx, &session_id, &title)
        }
        RpcRequest::AcpSetArchived {
            session_id,
            archived,
        } => handle_acp_set_archived(ctx, &session_id, archived),
        RpcRequest::AcpHistoryList { session_id, cursor } => {
            let page = crate::acp::native_sessions(&session_id, cursor.as_deref())
                .map_err(map_session_error)?;
            let active_native_id = crate::acp::native_session_id(&session_id);
            let mut val = to_json(&page)?;
            if let Some(obj) = val.as_object_mut() {
                obj.insert(
                    "activeNativeId".to_owned(),
                    active_native_id.map(Value::String).unwrap_or(Value::Null),
                );
            }
            Ok(RpcResponse::AcpHistoryList { page: val })
        }
        RpcRequest::AcpHistoryDelete {
            session_id,
            native_id,
        } => handle_acp_history_delete(ctx, &session_id, &native_id),

        // --- R9 Self-Hosted VAPID Web Push ---
        RpcRequest::WebPushStatus => {
            let payload =
                webpush::mobile_web_push_status(&ctx.db, &AppCredentialStore, &ctx.device_id)
                    .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
            Ok(RpcResponse::WebPushStatus(payload))
        }
        RpcRequest::WebPushSubscribe {
            endpoint,
            p256dh,
            auth,
            label,
        } => {
            let cfg = load_config(&ctx.db)
                .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
            if !cfg.web_push_enabled {
                return Err(RpcErrorPayload::new(
                    ErrorCode::UnsupportedCapability,
                    "桌面端尚未启用 Web Push（VAPID），请先在远程控制设置中开启",
                ));
            }
            webpush::upsert_subscription(
                &ctx.db,
                &AppCredentialStore,
                &ctx.device_id,
                &endpoint,
                &p256dh,
                &auth,
                label.as_deref(),
                false,
            )
            .map_err(|err| RpcErrorPayload::new(ErrorCode::InvalidRequest, err))?;
            audit_allowed(
                ctx,
                AuditEventKind::ApprovalSubmitted,
                "web_push_subscribe",
                None,
            );
            let payload =
                webpush::mobile_web_push_status(&ctx.db, &AppCredentialStore, &ctx.device_id)
                    .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
            Ok(RpcResponse::WebPushStatus(payload))
        }
        RpcRequest::WebPushUnsubscribe { endpoint } => {
            webpush::remove_device_subscriptions(
                &ctx.db,
                &AppCredentialStore,
                &ctx.device_id,
                endpoint.as_deref(),
            )
            .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
            audit_allowed(
                ctx,
                AuditEventKind::ApprovalSubmitted,
                "web_push_unsubscribe",
                None,
            );
            let payload =
                webpush::mobile_web_push_status(&ctx.db, &AppCredentialStore, &ctx.device_id)
                    .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
            Ok(RpcResponse::WebPushStatus(payload))
        }
        RpcRequest::WebPushSetPreferences { preferences } => {
            let effective =
                webpush::set_device_preferences(&ctx.db, &ctx.device_id, preferences)
                    .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?
                    .ok_or_else(|| {
                        RpcErrorPayload::new(
                            ErrorCode::InvalidRequest,
                            "此设备尚未开启后台推送，无法保存推送偏好",
                        )
                    })?;
            audit_allowed(
                ctx,
                AuditEventKind::ApprovalSubmitted,
                "web_push_set_preferences",
                None,
            );
            Ok(RpcResponse::WebPushPreferences(effective))
        }

        // --- R14 Tiered ACP Permission Profile ---
        RpcRequest::AcpSetPermissionProfile {
            session_id,
            profile,
        } => handle_acp_set_permission_profile(ctx, &session_id, profile),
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
        features: host_features(),
    }))
}

/// What this desktop offers beyond the base protocol. The phone hides a function whose name is
/// missing instead of guessing from an error.
fn host_features() -> Vec<String> {
    let mut features = vec![
        FEATURE_REPLY_MARKER.to_owned(),
        FEATURE_PUSH_PREFERENCES.to_owned(),
    ];
    if attachments::available() {
        features.push(FEATURE_ATTACHMENT_UPLOAD.to_owned());
    }
    features
}

fn handle_subscribe(
    ctx: &RpcContext,
    acp_cursors: std::collections::BTreeMap<String, u64>,
    pty_offsets: std::collections::BTreeMap<String, u64>,
    focused_session_id: Option<&str>,
    summary_only: bool,
) -> Result<RpcResponse, RpcErrorPayload> {
    let focus = focused_session_id
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut acp_catchups = Vec::with_capacity(acp_cursors.len());
    for (session_id, after_seq) in acp_cursors {
        if summary_only && focus.is_none_or(|target| target != session_id.as_str()) {
            continue;
        }
        if let Ok(payload) = acp_catch_up(&session_id, after_seq) {
            acp_catchups.push(payload);
        }
    }
    let mut pty_replays = Vec::with_capacity(pty_offsets.len());
    for (session_id, after_offset) in pty_offsets {
        if summary_only && focus.is_none_or(|target| target != session_id.as_str()) {
            continue;
        }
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

fn handle_workbench_summary(ctx: &RpcContext) -> Result<RpcResponse, RpcErrorPayload> {
    let cfg = load_config(&ctx.db)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    let attn = collect_live_attention_with_db(Some(&ctx.db));
    let remote_hosts = build_remote_project_host_map(&ctx.db);
    let acp_list = crate::acp::list_digests();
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

    let meta_map = load_all_session_meta(&ctx.db);
    let now = unix_now_secs();

    Ok(RpcResponse::WorkbenchSummary(WorkbenchSummaryPayload {
        host_id: cfg.host_id,
        host_name: cfg.host_name,
        generated_at: now,
        attention: attn.items,
        secret_notices: attn.secret_notices,
        acp_sessions: acp_list
            .iter()
            .map(|digest| build_acp_session_summary(&ctx.db, digest, meta_map.get(&digest.id), now))
            .collect(),
        pty_sessions: pty_list
            .into_iter()
            .filter_map(|s| serialize_pty_session(&s, &remote_hosts))
            .collect(),
        pty_grids,
        unattached_remote_sessions,
    }))
}

fn build_acp_session_summary(
    db: &Database,
    digest: &crate::acp::AcpSessionDigest,
    meta: Option<&RemoteSessionMeta>,
    fallback_updated_at: u64,
) -> AcpSessionSummary {
    let profile = from_acp_permission_profile(digest.permission_profile);
    let permission_profile = if profile != RemotePermissionProfile::Manual || crate::acp::is_held(&digest.id) {
        profile
    } else {
        load_session_permission_profile(db, &digest.id)
            .filter(|p| *p != RemotePermissionProfile::AutoYolo || digest.auto_approve)
            .unwrap_or(profile)
    };
    let updated_at = digest
        .updated_at
        .as_deref()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .and_then(|dt| u64::try_from(dt.timestamp()).ok())
        .unwrap_or(fallback_updated_at);
    AcpSessionSummary {
        id: digest.id.clone(),
        tool_id: digest.tool_id.clone(),
        project_id: digest.project_id.clone(),
        directory: digest.directory.clone(),
        state: digest.state.to_owned(),
        title: digest.title.clone(),
        custom_title: meta.and_then(|m| m.custom_title.clone()),
        archived: meta.is_some_and(|m| m.archived),
        pending_count: digest.pending_count,
        timeline_count: digest.timeline_count,
        last_message_preview: digest.last_message_preview.clone(),
        seq: digest.seq,
        updated_at,
        has_ssh_owner: digest.has_ssh_owner,
        end_reason: digest.end_reason.to_owned(),
        permission_profile,
        permission_profile_locked: digest.permission_profile_locked
            || (digest.auto_approve && !digest.auto_approve_toggle),
        native_id: digest.native_id.clone(),
        reply_marker: Some(AcpReplyMarker {
            message_id: digest.reply.message_id.clone(),
            length: digest.reply.length as u64,
            outcome: digest.reply.outcome.to_owned(),
            turn_id: digest.reply.turn_id.clone(),
        }),
    }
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

    let meta_map = load_all_session_meta(&ctx.db);

    Ok(RpcResponse::WorkbenchSnapshot(WorkbenchSnapshotPayload {
        host_id: cfg.host_id,
        host_name: cfg.host_name,
        generated_at: unix_now_secs(),
        attention: attn.items,
        secret_notices: attn.secret_notices,
        acp_sessions: acp_list
            .into_iter()
            .filter_map(|s| serialize_acp_session_with_meta(&ctx.db, &s, meta_map.get(&s.id)))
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

fn enrich_catalog_adapter(
    descriptor: &crate::adapters::PublishedDescriptor,
    installed: bool,
) -> Option<Value> {
    let acp_supported = descriptor.descriptor.acp.state != "unsupported"
        && descriptor.descriptor.acp.entry.is_some();
    let acp_reason = (!descriptor.descriptor.acp.reason.trim().is_empty())
        .then(|| descriptor.descriptor.acp.reason.to_owned());
    let yolo_supported = descriptor.descriptor.yolo_available;
    let launch_supported = descriptor.descriptor.launch_form != crate::adapters::LaunchForm::Desktop
        && descriptor.descriptor.launch.state != "unsupported";
    let mut val = serde_json::to_value(descriptor).ok()?;
    if let Some(obj) = val.as_object_mut() {
        obj.insert("installed".to_owned(), Value::Bool(installed));
        obj.insert("acpSupported".to_owned(), Value::Bool(acp_supported));
        if let Some(reason) = acp_reason {
            obj.insert("acpReason".to_owned(), Value::String(reason));
        }
        obj.insert("yoloSupported".to_owned(), Value::Bool(yolo_supported));
        obj.insert("launchSupported".to_owned(), Value::Bool(launch_supported));
    }
    Some(val)
}

/// Strip Windows verbatim path prefixes (`\\?\` and `\\?\UNC\`) so paths displayed to mobile
/// clients or passed into Git worktree / terminal launchers never carry raw `\\?\` syntax.
pub(crate) fn normalize_display_path(raw: &str) -> String {
    if let Some(after) = raw.strip_prefix(r"\\?\") {
        if let Some(unc_tail) = after
            .strip_prefix(r"UNC\")
            .or_else(|| after.strip_prefix(r"unc\"))
            .or_else(|| {
                (after.len() >= 4
                    && after.as_bytes()[..3].eq_ignore_ascii_case(b"unc")
                    && after.as_bytes()[3] == b'\\')
                    .then(|| &after[4..])
            })
        {
            return format!(r"\\{unc_tail}");
        }
        return after.to_owned();
    }
    raw.to_owned()
}

fn normalize_workspace_paths(
    mut workspace: crate::workspaces::Workspace,
) -> crate::workspaces::Workspace {
    if let Some(ref mut manifest_path) = workspace.manifest_path {
        *manifest_path = normalize_display_path(manifest_path);
    }
    for repo in &mut workspace.repositories {
        for loc in &mut repo.locations {
            if let Some(ref mut path) = loc.path {
                *path = normalize_display_path(path);
            }
            for wt in &mut loc.worktrees {
                wt.path = normalize_display_path(&wt.path);
            }
        }
    }
    workspace
}

#[cfg_attr(not(windows), allow(dead_code))]
fn enumerate_drives_with(mut is_accessible_dir: impl FnMut(&str) -> bool) -> Vec<String> {
    (b'A'..=b'Z')
        .filter_map(|letter| {
            let root = format!("{}:\\", letter as char);
            is_accessible_dir(&root).then_some(root)
        })
        .collect()
}

#[cfg(windows)]
fn enumerate_local_drives() -> Vec<String> {
    enumerate_drives_with(|root| std::fs::metadata(root).ok().is_some_and(|m| m.is_dir()))
}

#[cfg(not(windows))]
fn enumerate_local_drives() -> Vec<String> {
    Vec::new()
}

fn handle_launch_catalog(ctx: &RpcContext) -> Result<RpcResponse, RpcErrorPayload> {
    let mut projects = Vec::new();
    for mut project in crate::projects::list(&ctx.db).unwrap_or_default() {
        if let Some(ref mut path) = project.path {
            *path = normalize_display_path(path);
        }
        let Ok(mut val) = serde_json::to_value(&project) else {
            continue;
        };
        if let Some(obj) = val.as_object_mut() {
            obj.insert("isRemote".to_owned(), Value::Bool(false));
            if let Some(path) = project.path.as_deref().filter(|p| !p.trim().is_empty()) {
                match crate::git_context::worktrees_checked(std::path::Path::new(path)) {
                    Ok(mut worktrees) => {
                        for wt in &mut worktrees {
                            wt.path = normalize_display_path(&wt.path);
                        }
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
                if let Some(path_str) = obj.get("path").and_then(Value::as_str).map(normalize_display_path) {
                    obj.insert("path".to_owned(), Value::String(path_str));
                }
                obj.insert("isRemote".to_owned(), Value::Bool(true));
                obj.insert(
                    "remoteProjectKey".to_owned(),
                    Value::String(format!("remote:{}", rp.id)),
                );
            }
            projects.push(val);
        }
    }

    let workspaces = crate::workspaces::local_host_id()
        .ok()
        .and_then(|host_id| crate::workspaces::list(&ctx.db, &host_id).ok())
        .unwrap_or_default()
        .into_iter()
        .map(normalize_workspace_paths)
        .filter_map(|w| serde_json::to_value(w).ok())
        .collect();
    let presets = crate::acp_presets::list(&ctx.db)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|p| serde_json::to_value(p).ok())
        .collect();
    let catalog = crate::commands::adapter_catalog_for_db(&ctx.db)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err.message))?;
    let custom_paths: std::collections::HashMap<String, std::path::PathBuf> = ctx
        .db
        .with_connection(|conn| {
            let mut stmt = conn
                .prepare("SELECT tool, path FROM installation_choices")
                .map_err(|err| err.to_string())?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        std::path::PathBuf::from(row.get::<_, String>(1)?),
                    ))
                })
                .map_err(|err| err.to_string())?;
            Ok(rows.filter_map(Result::ok).collect())
        })
        .unwrap_or_default();
    let registry = crate::adapters::Registry::builtins();
    let home = dirs::home_dir();
    let mut adapters: Vec<Value> = catalog
        .registered
        .into_iter()
        .filter(|d| catalog.managed_ids.iter().any(|id| id == d.descriptor.id))
        .filter_map(|d| {
            let installed = home.as_deref().is_some_and(|h| {
                crate::native::adapter::has_installation_fast(
                    &registry,
                    d.descriptor.id,
                    custom_paths.get(d.descriptor.id).map(std::path::PathBuf::as_path),
                    h,
                )
            });
            enrich_catalog_adapter(&d, installed)
        })
        .collect();
    // R16: Expose enabled & confirmed local custom stdio ACP agents read-only to mobile LaunchCatalog.
    // `AcpCustomAgentSummary` never includes env vars or credential references.
    for custom in crate::acp::custom_agents::list_enabled(&ctx.db) {
        adapters.push(json!({
            "id": custom.tool_id,
            "name": custom.name,
            "installed": true,
            "acpSupported": true,
            "launchSupported": true,
            "yoloSupported": true,
            "custom": true,
            "customAgentId": custom.id,
            "description": custom.description,
            "version": custom.version,
            "descriptor": {
                "id": custom.tool_id,
                "name": custom.name,
                "launchForm": "acp",
                "yoloAvailable": true,
                "acp": {
                    "state": "supported",
                    "remoteRefusal": "自定义本地 stdio ACP Agent 仅支持桌面主机本地启动，不支持 SSH 远端目标"
                }
            }
        }));
    }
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
    let home_directory = home.map(|p| normalize_display_path(&p.to_string_lossy()));
    let acp_config_catalog = crate::acp::config_catalog::list(&ctx.db)
        .into_iter()
        .filter_map(|entry| serde_json::to_value(entry).ok())
        .collect();

    Ok(RpcResponse::LaunchCatalog(LaunchCatalogPayload {
        generated_at: unix_now_secs(),
        projects,
        workspaces,
        presets,
        adapters,
        remote_targets,
        home_directory,
        acp_config_catalog,
    }))
}

fn expand_local_path(raw: &str) -> Result<std::path::PathBuf, RpcErrorPayload> {
    let normalized = normalize_display_path(raw.trim());
    let trimmed = normalized.as_str();
    if trimmed.is_empty() || trimmed == "~" {
        return dirs::home_dir().ok_or_else(|| {
            RpcErrorPayload::new(
                ErrorCode::InternalError,
                "Unable to resolve user home directory",
            )
        });
    }
    if let Some(tail) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        let home = dirs::home_dir().ok_or_else(|| {
            RpcErrorPayload::new(
                ErrorCode::InternalError,
                "Unable to resolve user home directory",
            )
        })?;
        return Ok(home.join(tail));
    }
    Ok(std::path::PathBuf::from(trimmed))
}

fn remote_git_context_is_repo<E>(
    result: Result<Option<crate::git_context::GitContext>, E>,
) -> bool {
    result.ok().flatten().is_some()
}

fn handle_list_directories(
    ctx: &RpcContext,
    target_id: Option<&str>,
    path: Option<&str>,
) -> Result<RpcResponse, RpcErrorPayload> {
    const MAX_LISTED_DIRS: usize = 200;

    if let Some(tid) = target_id.map(str::trim).filter(|s| !s.is_empty()) {
        crate::remote::ensure_enabled(&ctx.db)
            .map_err(|err| RpcErrorPayload::new(ErrorCode::UnsupportedCapability, err.to_string()))?;
        let target = crate::remote::list_targets(&ctx.db)
            .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err.to_string()))?
            .into_iter()
            .find(|item| item.id == tid && item.enabled)
            .ok_or_else(|| {
                RpcErrorPayload::new(
                    ErrorCode::NotFound,
                    format!("Remote SSH target '{tid}' not found or disabled"),
                )
            })?;
        let parent = path
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(normalize_display_path)
            .or_else(|| {
                target
                    .default_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|p| !p.is_empty())
                    .map(normalize_display_path)
            })
            .unwrap_or_else(|| {
                crate::remote::list_projects(&ctx.db, Some(&target.id))
                    .ok()
                    .and_then(|list| list.into_iter().next())
                    .and_then(|first| {
                        let norm = first.path.trim().trim_end_matches('/');
                        norm.rsplit_once('/').map(|(p, _)| {
                            if p.is_empty() {
                                "/".to_owned()
                            } else {
                                p.to_owned()
                            }
                        })
                    })
                    .unwrap_or_else(|| "/".to_owned())
            });
        let listing = crate::remote::list_directories(&target, &parent)
            .map_err(|err| RpcErrorPayload::new(ErrorCode::InvalidRequest, err.to_string()))?;
        let is_git_repo =
            remote_git_context_is_repo(crate::remote::git_context::read(&target, &listing.parent));
        return Ok(RpcResponse::Directories {
            parent: normalize_display_path(&listing.parent),
            items: listing
                .items
                .into_iter()
                .map(|item| normalize_display_path(&item))
                .collect(),
            truncated: listing.truncated,
            is_git_repo,
            drives: Vec::new(),
        });
    }

    let raw = path.unwrap_or("");
    let candidate = expand_local_path(raw)?;
    if !candidate.exists() {
        return Err(RpcErrorPayload::new(
            ErrorCode::NotFound,
            format!(
                "Directory does not exist: {}",
                normalize_display_path(&candidate.to_string_lossy())
            ),
        ));
    }
    let resolved = candidate.canonicalize().map_err(|err| {
        RpcErrorPayload::new(
            ErrorCode::InvalidRequest,
            format!(
                "Cannot access directory {}: {err}",
                normalize_display_path(&candidate.to_string_lossy())
            ),
        )
    })?;
    let resolved_display = normalize_display_path(&resolved.to_string_lossy());
    if !resolved.is_dir() {
        return Err(RpcErrorPayload::new(
            ErrorCode::InvalidRequest,
            format!("Path is not a directory: {resolved_display}"),
        ));
    }

    let read_dir = std::fs::read_dir(&resolved).map_err(|err| {
        RpcErrorPayload::new(
            ErrorCode::InvalidRequest,
            format!("Unable to read directory {resolved_display}: {err}"),
        )
    })?;

    let mut entries: Vec<(String, String, String)> = Vec::new();
    for entry in read_dir.flatten() {
        let entry_path = entry.path();
        if !entry_path.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let full = normalize_display_path(&entry_path.to_string_lossy());
        entries.push((name.to_ascii_lowercase(), name, full));
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let truncated = entries.len() > MAX_LISTED_DIRS;
    entries.truncate(MAX_LISTED_DIRS);
    let items = entries.into_iter().map(|(_, _, full)| full).collect();
    let is_git_repo = crate::git_context::main_checkout(&resolved).is_some();

    Ok(RpcResponse::Directories {
        parent: resolved_display,
        items,
        truncated,
        is_git_repo,
        drives: enumerate_local_drives(),
    })
}

fn handle_worktree_base_preview(
    ctx: &RpcContext,
    directory: &str,
    base: Option<Value>,
    task_text: Option<&str>,
) -> Result<RpcResponse, RpcErrorPayload> {
    let trimmed = directory.trim();
    if trimmed.is_empty() {
        return Err(RpcErrorPayload::new(
            ErrorCode::InvalidRequest,
            "Directory is required for worktree base preview",
        ));
    }
    let dir_path = expand_local_path(trimmed)?;
    let parsed_base: Option<crate::git_worktree::WorktreeBase> = match base {
        Some(val) if !val.is_null() => Some(serde_json::from_value(val).map_err(|err| {
            RpcErrorPayload::new(
                ErrorCode::InvalidRequest,
                format!("Invalid worktree base specification: {err}"),
            )
        })?),
        _ => None,
    };
    let configured = crate::git_worktree::read_default_base(&ctx.db, &dir_path)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    let preview = crate::git_worktree::base_preview_for(
        &dir_path,
        parsed_base.as_ref(),
        task_text,
        configured.as_deref(),
    )
    .map_err(|err| RpcErrorPayload::new(ErrorCode::InvalidRequest, err))?;
    Ok(RpcResponse::WorktreeBasePreview {
        preview: to_json(&preview)?,
    })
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

        // Custom remote directory outside registered remote projects (or on a target with no
        // saved remote projects): validate the target is enabled and the path syntax is valid,
        // then route via `remote:<target_id>:dir` so `launch::remote_launch_plan` launches there.
        if let Some(tid) = target_id.map(str::trim).filter(|id| !id.is_empty()) {
            let target_enabled = crate::remote::list_targets(db)
                .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err.to_string()))?
                .into_iter()
                .any(|item| item.id == tid && item.enabled);
            if !target_enabled {
                return Err(RpcErrorPayload::new(
                    ErrorCode::NotFound,
                    format!("Remote SSH target '{tid}' not found or disabled"),
                ));
            }
            if !crate::remote::valid_remote_project_path(dir) {
                return Err(RpcErrorPayload::new(
                    ErrorCode::InvalidRequest,
                    format!("Invalid remote directory path: {dir}"),
                ));
            }
            return Ok(format!(
                "remote:{tid}{}",
                crate::launch::REMOTE_TARGET_DIR_SUFFIX
            ));
        }
    }

    if let Some(first) = remote_projects.first() {
        return Ok(format!("remote:{}", first.id));
    }

    Err(RpcErrorPayload::new(
        ErrorCode::NotFound,
        "No remote project is configured on this SSH target; provide a valid remote directory or add a remote project on desktop",
    ))
}

/// Resolved workspace association metadata recorded after a workspace-backed launch.
struct ResolvedWorkspaceBinding {
    workspace_id: String,
    repository_id: String,
    host_id: String,
    directory: String,
    project_id: Option<String>,
    target_id: Option<String>,
}

fn pick_workspace_location<'a>(
    repo: &'a crate::workspaces::WorkspaceRepository,
    target_id: Option<&str>,
) -> Option<&'a crate::workspaces::WorkspaceLocation> {
    if let Some(tid) = target_id {
        repo.locations.iter().find(|loc| {
            loc.target_id.as_deref() == Some(tid)
                && loc.path.as_deref().is_some_and(|p| !p.trim().is_empty())
        })
    } else {
        repo.locations
            .iter()
            .find(|loc| {
                loc.target_id.is_none()
                    && loc.available
                    && loc.path.as_deref().is_some_and(|p| !p.trim().is_empty())
            })
            .or_else(|| {
                repo.locations.iter().find(|loc| {
                    loc.target_id.is_none()
                        && loc.path.as_deref().is_some_and(|p| !p.trim().is_empty())
                })
            })
            .or_else(|| {
                repo.locations
                    .iter()
                    .find(|loc| loc.path.as_deref().is_some_and(|p| !p.trim().is_empty()))
            })
    }
}

fn resolve_workspace_binding(
    db: &Database,
    workspace_id: &str,
    repository_id: Option<&str>,
    target_id: Option<&str>,
) -> Result<ResolvedWorkspaceBinding, RpcErrorPayload> {
    let host_id = crate::workspaces::local_host_id()
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    let workspace = crate::workspaces::get(db, &host_id, workspace_id)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::NotFound, err))?;

    let (repo, location) = if let Some(rid) = repository_id.map(str::trim).filter(|s| !s.is_empty())
    {
        let repo = workspace
            .repositories
            .iter()
            .find(|r| r.id == rid)
            .ok_or_else(|| {
                RpcErrorPayload::new(
                    ErrorCode::NotFound,
                    format!("Repository '{rid}' not found in workspace '{workspace_id}'"),
                )
            })?;
        let loc = pick_workspace_location(repo, target_id).ok_or_else(|| {
            RpcErrorPayload::new(
                ErrorCode::NotFound,
                format!("Repository '{rid}' has no available directory on this host"),
            )
        })?;
        (repo, loc)
    } else {
        workspace
            .repositories
            .iter()
            .find_map(|repo| pick_workspace_location(repo, target_id).map(|loc| (repo, loc)))
            .ok_or_else(|| {
                RpcErrorPayload::new(
                    ErrorCode::NotFound,
                    format!("Workspace '{workspace_id}' has no available repository directory"),
                )
            })?
    };

    let dir = location
        .path
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .ok_or_else(|| {
            RpcErrorPayload::new(
                ErrorCode::NotFound,
                "Selected workspace repository has no configured directory",
            )
        })?;

    Ok(ResolvedWorkspaceBinding {
        workspace_id: workspace.id.clone(),
        repository_id: repo.id.clone(),
        host_id: location.host_id.clone(),
        directory: normalize_display_path(dir),
        project_id: location.project_id.clone(),
        target_id: location.target_id.clone(),
    })
}

fn build_launch_envelope_with_workspace(
    ctx: &RpcContext,
    request: RemoteLaunchRequest,
) -> Result<(crate::launch::LaunchEnvelope, Option<ResolvedWorkspaceBinding>), RpcErrorPayload> {
    let db: &Database = &ctx.db;
    let interaction = match request.interaction {
        RemoteLaunchInteraction::Acp => crate::launch::InteractionMode::Acp,
        RemoteLaunchInteraction::Terminal => crate::launch::InteractionMode::Terminal,
    };
    let mode = match request.mode {
        RemoteLaunchMode::Normal => LaunchMode::Normal,
        RemoteLaunchMode::Yolo => LaunchMode::Yolo,
    };

    // Resolve optional ACP preset configuration (never includes MCP secrets; ACP-only per launch.rs:1950-1960).
    let (
        protocol,
        additional_directories,
        system_prompt,
        mcp_servers,
        preset_initial_settings,
    ) = if interaction == crate::launch::InteractionMode::Acp {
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
                preset
                    .additional_directories
                    .into_iter()
                    .map(|dir| normalize_display_path(&dir))
                    .collect(),
                preset.system_prompt,
                mcp_specs,
                preset.initial_settings,
            )
        } else {
            (None, Vec::new(), None, Vec::new(), Vec::new())
        }
    } else {
        (None, Vec::new(), None, Vec::new(), Vec::new())
    };

    // Parse & merge pre-launch ACP initial settings (explicit request overrides preset per selector).
    let acp_initial_settings = if interaction == crate::launch::InteractionMode::Acp {
        let parsed_req: Vec<crate::acp::AcpInitialSetting> = request
            .acp_initial_settings
            .into_iter()
            .map(|val| {
                serde_json::from_value(val).map_err(|err| {
                    RpcErrorPayload::new(
                        ErrorCode::InvalidRequest,
                        format!("Invalid acp_initial_settings entry: {err}"),
                    )
                })
            })
            .collect::<Result<_, _>>()?;
        let clean_req = crate::acp::sanitize_initial_settings(&parsed_req)
            .map_err(|err| RpcErrorPayload::new(ErrorCode::InvalidRequest, err))?;
        let mut merged: Vec<crate::acp::AcpInitialSetting> = Vec::new();
        for setting in preset_initial_settings {
            if !clean_req.iter().any(|r| r.selector == setting.selector)
                && !merged.iter().any(|m| m.selector == setting.selector)
            {
                merged.push(setting);
            }
        }
        merged.extend(clean_req);
        crate::acp::sanitize_initial_settings(&merged)
            .map_err(|err| RpcErrorPayload::new(ErrorCode::InvalidRequest, err))?
    } else if !request.acp_initial_settings.is_empty() {
        return Err(RpcErrorPayload::new(
            ErrorCode::InvalidRequest,
            "acpInitialSettings：只有 ACP 对话可以预选模式、模型或思考强度",
        ));
    } else {
        Vec::new()
    };

    // Map initial attachments (strictly ACP-only; never silently drop).
    let PreparedAttachments { mapped: initial_attachments, uploads, .. } =
        prepare_attachments(ctx, &request.initial_attachments)?;
    if !initial_attachments.is_empty() && interaction != crate::launch::InteractionMode::Acp {
        return Err(RpcErrorPayload::new(
            ErrorCode::InvalidRequest,
            "initialAttachments：只有 ACP 对话可以携带初始附件",
        ));
    }

    let mut directory = request
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            request
                .directory
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .map(normalize_display_path);
    let mut target_id = request
        .target_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let mut req_project_id = request
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let mut workspace_binding = None;
    if let Some(ws_id) = request
        .workspace_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let binding = resolve_workspace_binding(
            db,
            ws_id,
            request.repository_id.as_deref(),
            target_id.as_deref(),
        )?;
        if directory.is_none() {
            directory = Some(binding.directory.clone());
        }
        if target_id.is_none() && binding.target_id.is_some() {
            target_id = binding.target_id.clone();
        }
        if req_project_id.is_none() {
            req_project_id = binding.project_id.clone();
        }
        workspace_binding = Some(binding);
    }

    let is_remote = target_id.is_some()
        || req_project_id
            .as_deref()
            .is_some_and(|id| id.starts_with("remote:"));
    if is_remote && !uploads.is_empty() {
        return Err(uploads_unsupported());
    }

    if !is_remote {
        if let Some(raw_dir) = directory.as_deref() {
            if raw_dir == "~" || raw_dir.starts_with("~/") || raw_dir.starts_with("~\\") {
                let expanded = expand_local_path(raw_dir)?;
                directory = Some(normalize_display_path(&expanded.to_string_lossy()));
            } else {
                directory = Some(normalize_display_path(raw_dir));
            }
        }
    }

    let project_id = if is_remote {
        Some(resolve_remote_project_key(
            db,
            target_id.as_deref(),
            req_project_id.as_deref(),
            directory.as_deref(),
        )?)
    } else {
        req_project_id
    };

    let resume_id = request
        .resume_native_id
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    if !initial_attachments.is_empty() && resume_id.is_some() {
        return Err(RpcErrorPayload::new(
            ErrorCode::InvalidRequest,
            "initialAttachments：恢复既有会话不能同时发送初始附件",
        ));
    }

    let (worktree_intent, task_text, worktree) = match request
        .worktree_mode
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        None | Some("given") => (
            crate::launch::WorktreeIntent::Given,
            None,
            crate::launch::WorktreeLaunchOptions::default(),
        ),
        Some("create") => {
            if resume_id.is_some() {
                return Err(RpcErrorPayload::new(
                    ErrorCode::InvalidRequest,
                    "Cannot create a new Git worktree when resuming an existing session",
                ));
            }
            if is_remote {
                return Err(RpcErrorPayload::new(
                    ErrorCode::InvalidRequest,
                    "Creating a new Git worktree is only supported for local repositories",
                ));
            }
            let base: Option<crate::git_worktree::WorktreeBase> = match request.worktree_base {
                Some(val) if !val.is_null() => Some(serde_json::from_value(val).map_err(|err| {
                    RpcErrorPayload::new(
                        ErrorCode::InvalidRequest,
                        format!("Invalid worktree_base specification: {err}"),
                    )
                })?),
                _ => None,
            };
            let branch = request
                .worktree_branch
                .map(|b| b.trim().to_owned())
                .filter(|b| !b.is_empty());
            (
                crate::launch::WorktreeIntent::Explicit,
                request.initial_prompt.clone(),
                crate::launch::WorktreeLaunchOptions {
                    base,
                    branch,
                    operation_id: None,
                    retry_directory: None,
                },
            )
        }
        Some(other) => {
            return Err(RpcErrorPayload::new(
                ErrorCode::InvalidRequest,
                format!("Unsupported worktree_mode '{other}'"),
            ));
        }
    };

    let (session_id, remote_intent, envelope_resume_native_id, initial_prompt) =
        match (interaction, is_remote, resume_id) {
            // Remote Terminal history resume uses `RemoteLaunchIntent::Conversation { native_id }`.
            // Remote PTY resume does not support an initial follow-up prompt (R7); reject explicitly.
            (crate::launch::InteractionMode::Terminal, true, Some(native_id)) => {
                if request
                    .initial_prompt
                    .as_deref()
                    .is_some_and(|p| !p.trim().is_empty())
                {
                    return Err(RpcErrorPayload::new(
                        ErrorCode::InvalidRequest,
                        "Remote PTY history resume does not support an initial follow-up prompt",
                    ));
                }
                (
                    None,
                    Some(crate::launch::RemoteLaunchIntent::Conversation { native_id }),
                    None,
                    None,
                )
            }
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

    let envelope = crate::launch::LaunchEnvelope {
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
            environment: None,
        },
        worktree_intent,
        task_text,
        worktree,
        acp_terminal_login: false,
        resume_native_id: envelope_resume_native_id,
        fork_source: None,
        protocol,
        additional_directories,
        system_prompt,
        mcp_servers,
        acp_initial_settings,
        initial_attachments,
    };

    Ok((envelope, workspace_binding))
}

/// Launch a conversation. Its uploaded files are taken before it starts, so a launch the phone
/// repeats after a timeout cannot start a second conversation with them.
fn handle_launch_session(
    ctx: &RpcContext,
    request: RemoteLaunchRequest,
) -> Result<RpcResponse, RpcErrorPayload> {
    let uploads = claim_uploads(ctx, &request.initial_attachments)?;
    start_with_uploads(&uploads, "sessionId", || launch_session(ctx, request))
}

fn launch_session(
    ctx: &RpcContext,
    request: RemoteLaunchRequest,
) -> Result<RpcResponse, RpcErrorPayload> {
    // The desktop may have disabled a tool while the phone's chooser was open.
    if request.target_id.as_deref().is_none_or(|id| id.trim().is_empty())
        && request.resume_native_id.as_deref().is_none_or(|id| id.trim().is_empty())
        && !request.tool_id.starts_with(crate::acp::custom_agents::CUSTOM_TOOL_ID_PREFIX)
    {
        let preferences = ctx.db.preferences()
            .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
        if !preferences.managed_tool_ids().contains(&request.tool_id) {
            return Err(RpcErrorPayload::new(
                ErrorCode::UnsupportedCapability,
                "该工具未在电脑上启用，请重新打开发起新对话或在电脑上启用工具",
            ));
        }
    }
    let (envelope, workspace_binding) = build_launch_envelope_with_workspace(ctx, request)?;
    if let Some(custom_id) = envelope
        .request
        .tool_id
        .strip_prefix(crate::acp::custom_agents::CUSTOM_TOOL_ID_PREFIX)
    {
        if envelope.request.remote_intent.is_some() {
            return Err(RpcErrorPayload::new(
                ErrorCode::UnsupportedCapability,
                "自定义本地 stdio ACP Agent 仅支持桌面主机本地启动，不支持 SSH 远端目标",
            ));
        }
        if envelope.request.interaction != Some(crate::launch::InteractionMode::Acp) {
            return Err(RpcErrorPayload::new(
                ErrorCode::UnsupportedCapability,
                "自定义本地 stdio ACP Agent 仅支持 ACP 对话模式",
            ));
        }
        let Some(_app) = &ctx.app else {
            return Err(RpcErrorPayload::new(
                ErrorCode::UnsupportedCapability,
                "Desktop launch host is unavailable in headless test mode",
            ));
        };
        let custom_id = custom_id.to_owned();
        return launch_custom_agent(ctx, &custom_id, envelope, workspace_binding);
    }
    let Some(app) = &ctx.app else {
        return Err(RpcErrorPayload::new(
            ErrorCode::UnsupportedCapability,
            "Desktop launch host is unavailable in headless test mode",
        ));
    };
    let result = crate::commands::launch_with_policy(
        app,
        envelope,
        crate::launch::TerminalPolicy::Workbench,
    )
    .map_err(|err| RpcErrorPayload::new(ErrorCode::InvalidRequest, err.message))?;
    if let (Some(binding), Some(session_id)) = (workspace_binding, result.session_id.as_deref()) {
        let resolved_dir = crate::acp::snapshot(session_id)
            .ok()
            .map(|snap| snap.directory)
            .or_else(|| {
                crate::session_host::list()
                    .into_iter()
                    .find(|s| s.id == session_id)
                    .map(|s| s.directory)
            })
            .filter(|d| !d.trim().is_empty())
            .unwrap_or(binding.directory);
        let _ = crate::workspaces::remember_session(
            &ctx.db,
            &crate::workspaces::SessionContext {
                session_id: session_id.to_owned(),
                workspace_id: binding.workspace_id,
                repository_id: binding.repository_id,
                host_id: binding.host_id,
                directory: normalize_display_path(&resolved_dir),
            },
        );
    }
    Ok(RpcResponse::LaunchResult {
        result: to_json(&result)?,
    })
}

fn launch_custom_agent(
    ctx: &RpcContext,
    custom_id: &str,
    envelope: crate::launch::LaunchEnvelope,
    workspace_binding: Option<ResolvedWorkspaceBinding>,
) -> Result<RpcResponse, RpcErrorPayload> {
    let agent = crate::acp::custom_agents::load(&ctx.db, custom_id)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::NotFound, err))?;
    let dir = envelope
        .request
        .directory
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| {
            agent
                .cwd
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(std::path::PathBuf::from)
        })
        .or_else(dirs::home_dir)
        .ok_or_else(|| {
            RpcErrorPayload::new(ErrorCode::InvalidRequest, "请选择有效的本地工作区目录")
        })?;
    if !dir.is_dir() {
        return Err(RpcErrorPayload::new(
            ErrorCode::InvalidRequest,
            "请选择有效的本地工作区目录",
        ));
    }
    let spec = crate::acp::custom_agents::build_acp_start(
        &agent,
        &crate::credentials::AppCredentialStore,
        dir,
        envelope.request.project_id.clone(),
        envelope.request.mode,
        envelope
            .protocol
            .unwrap_or(crate::acp::ProtocolPreference::Auto),
        envelope.request.initial_prompt.clone(),
        envelope.resume_native_id.clone(),
        crate::acp::SessionEnvironment::default(),
    )
    .map_err(|err| RpcErrorPayload::new(ErrorCode::InvalidRequest, err))?;
    let snap = crate::acp::start_with_attachments(spec, envelope.initial_attachments, None, None)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    if let Some(binding) = workspace_binding {
        let resolved_dir = if snap.directory.trim().is_empty() {
            binding.directory
        } else {
            snap.directory.clone()
        };
        let _ = crate::workspaces::remember_session(
            &ctx.db,
            &crate::workspaces::SessionContext {
                session_id: snap.id.clone(),
                workspace_id: binding.workspace_id,
                repository_id: binding.repository_id,
                host_id: binding.host_id,
                directory: normalize_display_path(&resolved_dir),
            },
        );
    }
    let result = crate::launch::LaunchResult {
        tool_id: envelope.request.tool_id,
        project_id: envelope.request.project_id,
        mode: envelope.request.mode,
        terminal: crate::launch::TerminalId::Workbench,
        interaction: crate::launch::InteractionMode::Acp,
        status: "started",
        session_id: Some(snap.id),
        remote_session_id: None,
        warnings: Vec::new(),
        env_summary: None,
    };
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
            environment: None,
        },
        worktree_intent: crate::launch::WorktreeIntent::Given,
        task_text: None,
        worktree: crate::launch::WorktreeLaunchOptions::default(),
        acp_terminal_login: false,
        resume_native_id: None,
        fork_source: None,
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

fn handle_prompts_list(
    ctx: &RpcContext,
    query: Option<String>,
    limit: Option<usize>,
) -> Result<RpcResponse, RpcErrorPayload> {
    let pq = crate::prompts::PromptQuery {
        search: query.unwrap_or_default().trim().to_owned(),
        include_other_scopes: true,
        limit: limit.unwrap_or(40).clamp(1, 100),
        ..Default::default()
    };
    let page = crate::prompts::query(&ctx.db, &pq)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    // Pure read-only template metadata; check full body with `secrets::parse_references`
    // without ever touching `CredentialStore` or resolving any secret value (R5, R9).
    let items = page
        .items
        .into_iter()
        .map(|item| {
            let has_secret_refs = match crate::prompts::get(&ctx.db, &item.id, None) {
                Ok(doc) => !crate::secrets::parse_references(&doc.body).is_empty(),
                Err(_) => !crate::secrets::parse_references(&item.preview).is_empty(),
            };
            RemotePromptSummary {
                id: item.id,
                title: item.title,
                preview: item.preview,
                tags: item.tags,
                favorite: item.favorite,
                updated_at: item.updated_at,
                has_secret_refs,
            }
        })
        .collect();
    Ok(RpcResponse::PromptsList {
        items,
        total: page.total,
    })
}

fn handle_prompts_get(ctx: &RpcContext, id: &str) -> Result<RpcResponse, RpcErrorPayload> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Err(RpcErrorPayload::new(
            ErrorCode::InvalidRequest,
            "Prompt id is required",
        ));
    }
    let doc = crate::prompts::get(&ctx.db, trimmed, None).map_err(|err| {
        if err.contains("不存在") {
            RpcErrorPayload::new(ErrorCode::NotFound, err)
        } else {
            RpcErrorPayload::new(ErrorCode::InternalError, err)
        }
    })?;
    let has_secret_refs = !crate::secrets::parse_references(&doc.body).is_empty();
    Ok(RpcResponse::PromptsGet(RemotePromptDocument {
        id: doc.id,
        title: doc.title,
        body: doc.body,
        tags: doc.tags,
        updated_at: doc.updated_at,
        has_secret_refs,
    }))
}

fn sanitize_channel_error(raw_error: &str, raw_endpoint: &str, redacted_target: &str) -> String {
    let trimmed_endpoint = raw_endpoint.trim();
    if !trimmed_endpoint.is_empty() && raw_error.contains(trimmed_endpoint) {
        return raw_error.replace(trimmed_endpoint, redacted_target);
    }
    raw_error.to_owned()
}

fn handle_notify_channels_status(ctx: &RpcContext) -> Result<RpcResponse, RpcErrorPayload> {
    let cfg = load_config(&ctx.db)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    let records = list_notify_channels(&ctx.db)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    // Strictly redact endpoint URLs via `redact_url_for_error` and never touch `CredentialStore` (R6, R9).
    let channels = records
        .into_iter()
        .map(|rec| {
            let redacted_target = redact_url_for_error(&rec.endpoint_url);
            let last_error = rec
                .last_error
                .map(|err| sanitize_channel_error(&err, &rec.endpoint_url, &redacted_target));
            RemoteNotifyChannelStatus {
                id: rec.channel_id,
                name: rec.name,
                kind: rec.kind,
                enabled: rec.enabled,
                redacted_target,
                last_sent_at: rec.last_sent_at,
                last_status: rec.last_status,
                last_error,
            }
        })
        .collect();
    Ok(RpcResponse::NotifyChannelsStatus {
        always_external: cfg.notify_always_external,
        channels,
    })
}

async fn handle_notify_channel_test(
    ctx: &RpcContext,
    channel_id: &str,
) -> Result<RpcResponse, RpcErrorPayload> {
    handle_notify_channel_test_with_creds(ctx, channel_id, &AppCredentialStore).await
}

async fn handle_notify_channel_test_with_creds(
    ctx: &RpcContext,
    channel_id: &str,
    creds: &(dyn CredentialStore + Sync),
) -> Result<RpcResponse, RpcErrorPayload> {
    let trimmed = channel_id.trim();
    if trimmed.is_empty() {
        return Err(RpcErrorPayload::new(
            ErrorCode::InvalidRequest,
            "channel_id is required",
        ));
    }
    let cfg = load_config(&ctx.db)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    let result = send_test_channel(&ctx.db, creds, trimmed, &cfg.host_id, &cfg.host_name)
        .await
        .map_err(|err| {
            if err.contains("不存在") {
                RpcErrorPayload::new(ErrorCode::NotFound, err)
            } else {
                RpcErrorPayload::new(ErrorCode::InternalError, err)
            }
        })?;
    Ok(RpcResponse::NotifyChannelTest {
        ok: result.ok,
        status_code: result.status_code,
        error: result.error,
    })
}

fn to_acp_permission_profile(profile: RemotePermissionProfile) -> crate::acp::AcpPermissionProfile {
    match profile {
        RemotePermissionProfile::Manual => crate::acp::AcpPermissionProfile::Manual,
        RemotePermissionProfile::WorkspaceSafe => crate::acp::AcpPermissionProfile::WorkspaceSafe,
        RemotePermissionProfile::AutoYolo => crate::acp::AcpPermissionProfile::AutoYolo,
    }
}

fn from_acp_permission_profile(profile: crate::acp::AcpPermissionProfile) -> RemotePermissionProfile {
    match profile {
        crate::acp::AcpPermissionProfile::Manual => RemotePermissionProfile::Manual,
        crate::acp::AcpPermissionProfile::WorkspaceSafe => RemotePermissionProfile::WorkspaceSafe,
        crate::acp::AcpPermissionProfile::AutoYolo => RemotePermissionProfile::AutoYolo,
    }
}

fn serialize_acp_session_with_meta(
    db: &Database,
    snap: &crate::acp::AcpSessionSnapshot,
    meta: Option<&RemoteSessionMeta>,
) -> Option<Value> {
    let mut val = serde_json::to_value(snap).ok()?;
    strip_desktop_only(&mut val);
    if let Some(obj) = val.as_object_mut() {
        if let Some(m) = meta {
            if let Some(ref title) = m.custom_title {
                obj.insert("customTitle".to_owned(), Value::String(title.clone()));
            }
            obj.insert("archived".to_owned(), Value::Bool(m.archived));
        } else if !obj.contains_key("archived") {
            obj.insert("archived".to_owned(), Value::Bool(false));
        }
        let live_profile = crate::acp::permission_profile(&snap.id)
            .map(from_acp_permission_profile)
            .unwrap_or_else(|_| {
                let snap_profile = from_acp_permission_profile(snap.permission_profile);
                if snap_profile != RemotePermissionProfile::Manual {
                    snap_profile
                } else {
                    load_session_permission_profile(db, &snap.id)
                        .filter(|p| *p != RemotePermissionProfile::AutoYolo || snap.auto_approve)
                        .unwrap_or(snap_profile)
                }
            });
        let locked = snap.permission_profile_locked || (snap.auto_approve && !snap.auto_approve_toggle);
        obj.insert(
            "permissionProfile".to_owned(),
            Value::String(live_profile.as_str().to_owned()),
        );
        obj.insert("permissionProfileLocked".to_owned(), Value::Bool(locked));
    }
    Some(val)
}

fn resolve_local_acp_directory(session_id: &str) -> Result<std::path::PathBuf, RpcErrorPayload> {
    let snap = crate::acp::snapshot(session_id).map_err(map_session_error)?;
    if snap.has_ssh_owner {
        return Err(RpcErrorPayload::new(
            ErrorCode::UnsupportedCapability,
            "SSH 远端会话暂不支持本地工作区文件或 Git 写操作",
        ));
    }
    let dir = snap.directory.trim();
    if dir.is_empty() {
        return Err(RpcErrorPayload::new(
            ErrorCode::NotFound,
            "会话缺少有效本地工作目录",
        ));
    }
    Ok(std::path::PathBuf::from(dir))
}

fn handle_git_delivery_status(session_id: &str) -> Result<RpcResponse, RpcErrorPayload> {
    let snap = crate::acp::snapshot(session_id).map_err(map_session_error)?;
    if snap.has_ssh_owner {
        let status = git_bridge::GitDeliveryStatus::unavailable(
            "SSH 远端会话仅支持只读 Worktree Diff，不支持本地 Git 交付操作",
        );
        return Ok(RpcResponse::GitDeliveryStatus {
            status: to_json(&status)?,
        });
    }
    let dir = std::path::PathBuf::from(snap.directory.trim());
    let status = git_bridge::inspect_status(&dir);
    Ok(RpcResponse::GitDeliveryStatus {
        status: to_json(&status)?,
    })
}

fn handle_git_stage(
    ctx: &RpcContext,
    session_id: &str,
    paths: Option<&[String]>,
    unstage: bool,
    expected_revision: Option<&str>,
) -> Result<RpcResponse, RpcErrorPayload> {
    let dir = resolve_local_acp_directory(session_id)?;
    let status = git_bridge::stage_files(&dir, paths, unstage, expected_revision)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InvalidRequest, err))?;
    publish_acp_worktree_changed(session_id, "git_stage");
    audit_allowed(ctx, AuditEventKind::HighRiskAction, "git_stage", Some(session_id));
    Ok(RpcResponse::GitDeliveryStatus {
        status: to_json(&status)?,
    })
}

fn handle_git_commit(
    ctx: &RpcContext,
    session_id: &str,
    title: &str,
    body: Option<&str>,
    stage_all: bool,
    expected_revision: Option<&str>,
) -> Result<RpcResponse, RpcErrorPayload> {
    let dir = resolve_local_acp_directory(session_id)?;
    let result = git_bridge::commit(&dir, title, body, stage_all, expected_revision)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InvalidRequest, err))?;
    publish_acp_worktree_changed(session_id, "git_commit");
    audit_allowed(ctx, AuditEventKind::HighRiskAction, "git_commit", Some(session_id));
    Ok(RpcResponse::GitCommitResult {
        result: to_json(&result)?,
    })
}

fn handle_git_push(
    ctx: &RpcContext,
    session_id: &str,
    remote: Option<&str>,
    set_upstream: bool,
) -> Result<RpcResponse, RpcErrorPayload> {
    let dir = resolve_local_acp_directory(session_id)?;
    let result = git_bridge::push(&dir, remote, set_upstream)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::Conflict, err))?;
    audit_allowed(ctx, AuditEventKind::HighRiskAction, "git_push", Some(session_id));
    Ok(RpcResponse::GitPushResult {
        result: to_json(&result)?,
    })
}

fn handle_git_merge_worktree(
    ctx: &RpcContext,
    session_id: &str,
    mode: RemoteGitMergeMode,
    target_branch: Option<&str>,
    keep_conflicts: bool,
    squash_message: Option<&str>,
) -> Result<RpcResponse, RpcErrorPayload> {
    let dir = resolve_local_acp_directory(session_id)?;
    let result = git_bridge::merge_worktree(
        &dir,
        GitMergeMode::from(mode),
        target_branch,
        keep_conflicts,
        squash_message,
    )
    .map_err(|err| RpcErrorPayload::new(ErrorCode::Conflict, err))?;
    publish_acp_worktree_changed(session_id, "git_merge_worktree");
    audit_allowed(
        ctx,
        AuditEventKind::HighRiskAction,
        "git_merge_worktree",
        Some(session_id),
    );
    Ok(RpcResponse::GitMergeWorktreeResult {
        result: to_json(&result)?,
    })
}

fn handle_git_create_pr(
    ctx: &RpcContext,
    session_id: &str,
    title: &str,
    body: Option<&str>,
    base_branch: Option<&str>,
    draft: bool,
) -> Result<RpcResponse, RpcErrorPayload> {
    let dir = resolve_local_acp_directory(session_id)?;
    let result = git_bridge::create_pr(&dir, title, body, base_branch, draft)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InvalidRequest, err))?;
    audit_allowed(ctx, AuditEventKind::HighRiskAction, "git_create_pr", Some(session_id));
    Ok(RpcResponse::GitCreatePrResult {
        result: to_json(&result)?,
    })
}

fn handle_workspace_list_tree(
    session_id: &str,
    relative_path: Option<&str>,
    show_hidden: bool,
    query: Option<&str>,
    limit: Option<usize>,
) -> Result<RpcResponse, RpcErrorPayload> {
    let dir = resolve_local_acp_directory(session_id)?;
    let tree = workspace_bridge::list_tree(&dir, relative_path, show_hidden, query, limit)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InvalidRequest, err))?;
    Ok(RpcResponse::WorkspaceTree {
        tree: to_json(&tree)?,
    })
}

fn handle_workspace_read_file(
    session_id: &str,
    relative_path: &str,
    start_line: Option<u32>,
    max_lines: Option<u32>,
    max_bytes: Option<u64>,
) -> Result<RpcResponse, RpcErrorPayload> {
    let dir = resolve_local_acp_directory(session_id)?;
    let file = workspace_bridge::read_file(&dir, relative_path, start_line, max_lines, max_bytes)
        .map_err(|err| {
            if err.contains("不存在") {
                RpcErrorPayload::new(ErrorCode::NotFound, err)
            } else {
                RpcErrorPayload::new(ErrorCode::InvalidRequest, err)
            }
        })?;
    Ok(RpcResponse::WorkspaceFile {
        file: to_json(&file)?,
    })
}

fn handle_acp_compact(ctx: &RpcContext, session_id: &str) -> Result<RpcResponse, RpcErrorPayload> {
    let snap = crate::acp::snapshot(session_id).map_err(map_session_error)?;
    match crate::acp::compact(session_id) {
        Ok(()) => {
            audit_allowed(ctx, AuditEventKind::ApprovalSubmitted, "acp_compact", Some(session_id));
            Ok(RpcResponse::ActionAck(simple_ack(
                true,
                false,
                Some("native".to_owned()),
            )))
        }
        Err(native_err) => {
            let has_slash_compact = snap.commands.iter().any(|cmd| {
                let n = cmd.name.trim().trim_start_matches('/');
                n.eq_ignore_ascii_case("compact")
            });
            if has_slash_compact {
                crate::acp::prompt(session_id, "/compact").map_err(map_session_error)?;
                audit_allowed(ctx, AuditEventKind::ApprovalSubmitted, "acp_compact", Some(session_id));
                Ok(RpcResponse::ActionAck(simple_ack(
                    true,
                    false,
                    Some("slash_command".to_owned()),
                )))
            } else {
                Err(RpcErrorPayload::new(
                    ErrorCode::UnsupportedCapability,
                    native_err,
                ))
            }
        }
    }
}

fn handle_acp_rename_session(
    ctx: &RpcContext,
    session_id: &str,
    title: &str,
) -> Result<RpcResponse, RpcErrorPayload> {
    let _ = crate::acp::snapshot(session_id).map_err(map_session_error)?;
    let meta = set_session_custom_title(&ctx.db, session_id, title)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    publish_session_meta_updated(session_id, meta.custom_title.clone(), meta.archived);
    audit_allowed(
        ctx,
        AuditEventKind::ApprovalSubmitted,
        "acp_rename_session",
        Some(session_id),
    );
    Ok(RpcResponse::ActionAck(simple_ack(
        true,
        false,
        meta.custom_title,
    )))
}

fn handle_acp_set_archived(
    ctx: &RpcContext,
    session_id: &str,
    archived: bool,
) -> Result<RpcResponse, RpcErrorPayload> {
    let _ = crate::acp::snapshot(session_id).map_err(map_session_error)?;
    let meta = set_session_archived(&ctx.db, session_id, archived)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    publish_session_meta_updated(session_id, meta.custom_title, meta.archived);
    audit_allowed(
        ctx,
        AuditEventKind::ApprovalSubmitted,
        "acp_set_archived",
        Some(session_id),
    );
    Ok(RpcResponse::ActionAck(simple_ack(
        true,
        false,
        Some(format!("archived={archived}")),
    )))
}

fn handle_acp_history_delete(
    ctx: &RpcContext,
    session_id: &str,
    native_id: &str,
) -> Result<RpcResponse, RpcErrorPayload> {
    let trimmed = native_id.trim();
    if trimmed.is_empty() {
        return Err(RpcErrorPayload::new(
            ErrorCode::InvalidRequest,
            "native_id 不能为空",
        ));
    }
    let _ = crate::acp::snapshot(session_id).map_err(map_session_error)?;
    if crate::acp::native_session_id(session_id).as_deref() == Some(trimmed) {
        return Err(RpcErrorPayload::new(
            ErrorCode::Conflict,
            "禁止删除当前正在运行的活跃会话历史记录",
        ));
    }
    crate::acp::delete_native_session(session_id, trimmed).map_err(map_session_error)?;
    attachments::conversation_deleted(&ctx.db, session_id, trimmed);
    audit_allowed(
        ctx,
        AuditEventKind::ApprovalSubmitted,
        "acp_history_delete",
        Some(session_id),
    );
    Ok(RpcResponse::ActionAck(simple_ack(
        true,
        false,
        Some(trimmed.to_owned()),
    )))
}

fn handle_acp_set_permission_profile(
    ctx: &RpcContext,
    session_id: &str,
    profile: RemotePermissionProfile,
) -> Result<RpcResponse, RpcErrorPayload> {
    let snap = crate::acp::snapshot(session_id).map_err(map_session_error)?;
    if matches!(snap.state, "closed" | "failed") {
        return Err(RpcErrorPayload::new(
            ErrorCode::SessionEnded,
            "会话已结束，无法切换权限档位",
        ));
    }
    if snap.permission_profile_locked || (snap.auto_approve && !snap.auto_approve_toggle) {
        return Err(RpcErrorPayload::new(
            ErrorCode::UnsupportedCapability,
            "当前会话以启动期锁定参数运行，无法在运行期切换权限档位",
        ));
    }

    let mode = crate::acp::set_permission_profile(session_id, to_acp_permission_profile(profile))
        .map_err(|err| {
            if err.contains("已结束") {
                RpcErrorPayload::new(ErrorCode::SessionEnded, err)
            } else if err.contains("锁定") || err.contains("不支持") {
                RpcErrorPayload::new(ErrorCode::UnsupportedCapability, err)
            } else {
                map_session_error(err)
            }
        })?;
    let _ = crate::workbench_restore::record_mode(&ctx.db, session_id, mode);

    let effective = crate::acp::permission_profile(session_id)
        .map(from_acp_permission_profile)
        .unwrap_or(profile);

    save_session_permission_profile(&ctx.db, session_id, effective)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    publish_permission_profile_changed(session_id, effective, false);

    let audit_kind = match effective {
        RemotePermissionProfile::Manual => AuditEventKind::ApprovalSubmitted,
        RemotePermissionProfile::WorkspaceSafe | RemotePermissionProfile::AutoYolo => {
            AuditEventKind::HighRiskAction
        }
    };
    audit_allowed(ctx, audit_kind, "acp_set_permission_profile", Some(session_id));

    Ok(RpcResponse::AcpPermissionProfile {
        session_id: session_id.to_owned(),
        profile: effective,
        locked: false,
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
        ..HistoryFilter::default()
    }
}

fn simple_ack(
    settled: bool,
    already_settled: bool,
    detail: Option<String>,
) -> ActionAckPayload {
    ActionAckPayload {
        settled,
        already_settled,
        detail,
        batch_results: None,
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
    settle_idempotently_with(request_id, || crate::acp::snapshot(session_id).is_ok(), action)
}

fn settle_idempotently_with(
    request_id: &str,
    session_exists: impl FnOnce() -> bool,
    action: impl FnOnce() -> Result<(), String>,
) -> Result<ActionAckPayload, RpcErrorPayload> {
    match action() {
        Ok(()) => Ok(simple_ack(true, false, None)),
        Err(err) => {
            let looks_settled = err.contains("已结束")
                || err.contains("已处理")
                || err.contains("不存在")
                || err.contains("已失效")
                || err.contains("expired");
            if looks_settled && session_exists() {
                Ok(simple_ack(
                    false,
                    true,
                    Some(format!(
                        "Pending request '{request_id}' was already settled by another client"
                    )),
                ))
            } else {
                Err(map_session_error(err))
            }
        }
    }
}

fn sanitize_batch_item_error(raw: &str) -> String {
    let cleaned = sanitize_notification_text(raw, 160);
    if cleaned.is_empty() {
        "Permission decision failed".to_owned()
    } else {
        cleaned
    }
}

/// Execute a pre-validated batch of permission decisions with per-item fault isolation (R1).
/// A single failing decision records `BatchPermissionItemStatus::Failed` with a sanitized error
/// message and never aborts remaining valid decisions in the batch.
fn execute_batch_permission_decisions(
    decisions: Vec<BatchPermissionDecision>,
    session_exists: impl Fn() -> bool,
    mut respond: impl FnMut(&str, Option<&str>) -> Result<(), String>,
) -> ActionAckPayload {
    let mut settled_count = 0usize;
    let mut already_count = 0usize;
    let mut failed_count = 0usize;
    let mut batch_results = Vec::with_capacity(decisions.len());

    for decision in decisions {
        let opt = if decision.cancelled {
            None
        } else {
            decision.option_id.as_deref()
        };
        match settle_idempotently_with(&decision.request_id, &session_exists, || {
            respond(&decision.request_id, opt)
        }) {
            Ok(ack) if ack.settled => {
                settled_count += 1;
                batch_results.push(BatchPermissionItemResult {
                    request_id: decision.request_id,
                    status: BatchPermissionItemStatus::Settled,
                    error: None,
                });
            }
            Ok(ack) if ack.already_settled => {
                already_count += 1;
                batch_results.push(BatchPermissionItemResult {
                    request_id: decision.request_id,
                    status: BatchPermissionItemStatus::AlreadySettled,
                    error: None,
                });
            }
            Ok(_) => {
                failed_count += 1;
                batch_results.push(BatchPermissionItemResult {
                    request_id: decision.request_id,
                    status: BatchPermissionItemStatus::Failed,
                    error: Some("Permission decision was not settled".to_owned()),
                });
            }
            Err(err) => {
                failed_count += 1;
                batch_results.push(BatchPermissionItemResult {
                    request_id: decision.request_id,
                    status: BatchPermissionItemStatus::Failed,
                    error: Some(sanitize_batch_item_error(&err.message)),
                });
            }
        }
    }

    ActionAckPayload {
        settled: settled_count > 0,
        already_settled: settled_count == 0 && failed_count == 0 && already_count > 0,
        detail: Some(format!(
            "settled={settled_count}, already_settled={already_count}, failed={failed_count}"
        )),
        batch_results: Some(batch_results),
    }
}

fn ensure_control_permission(
    ctx: &RpcContext,
    session_id: &str,
    action: &str,
) -> Result<(), RpcErrorPayload> {
    let permission = get_device(&ctx.db, &ctx.device_id)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?
        .map(|d| d.permission)
        .unwrap_or(DevicePermission::Readonly);
    if permission != DevicePermission::Control {
        let _ = record_audit(
            &ctx.db,
            AuditEventKind::ForbiddenRejected,
            AuditOutcome::Denied,
            Some(&ctx.device_id),
            Some(&ctx.device_name),
            Some(ctx.transport),
            Some(action),
            Some(session_id),
            Some(ErrorCode::ForbiddenReadOnly),
        );
        return Err(RpcErrorPayload::forbidden_readonly(action));
    }
    Ok(())
}

/// The attachments of one message, ready to be sent.
struct PreparedAttachments {
    mapped: Vec<AcpAttachment>,
    labels: Vec<QueuedAttachment>,
    /// The uploads among them, by the store's own id.
    uploads: Vec<String>,
}

fn prepare_attachments(ctx: &RpcContext, items: &[RemoteAcpAttachment]) -> Result<PreparedAttachments, RpcErrorPayload> {
    let counted = items.iter().filter(|item| !matches!(item, RemoteAcpAttachment::Audio { .. })).count();
    if counted > MAX_MESSAGE_ATTACHMENTS {
        return Err(RpcErrorPayload::new(
            ErrorCode::InvalidRequest,
            format!("attachment_limit: 一条消息的图片和文件合计最多 {MAX_MESSAGE_ATTACHMENTS} 个"),
        ));
    }
    let mut prepared = PreparedAttachments { mapped: Vec::new(), labels: Vec::new(), uploads: Vec::new() };
    for (index, item) in items.iter().enumerate() {
        let position = index + 1;
        let (attachment, kind, name) = match item {
            RemoteAcpAttachment::Image { mime_type, data_base64 } => (
                AcpAttachment::Image { mime_type: mime_type.clone(), data_base64: data_base64.clone() },
                "image",
                format!("image-{position} ({mime_type})"),
            ),
            RemoteAcpAttachment::Audio { mime_type, data_base64 } => (
                AcpAttachment::Audio { mime_type: mime_type.clone(), data_base64: data_base64.clone() },
                "audio",
                format!("audio-{position} ({mime_type})"),
            ),
            RemoteAcpAttachment::File { path } => {
                (AcpAttachment::File { path: path.clone(), upload: None }, "file", path.clone())
            }
            RemoteAcpAttachment::Uploaded { upload_id } => {
                let store = attachments::store()?;
                let stored = store.claim(&ctx.device_id, upload_id)?;
                // An older desktop reading a saved queue sees the path only.
                let path = crate::safe_fs::display(&store.resolve(&stored.id)?.path);
                prepared.uploads.push(stored.id.clone());
                let upload = AcpUploadRef { id: stored.id, name: stored.name.clone() };
                (AcpAttachment::File { path, upload: Some(upload) }, "file", stored.name)
            }
        };
        prepared.mapped.push(attachment);
        prepared.labels.push(QueuedAttachment { kind: kind.to_owned(), name });
    }
    Ok(prepared)
}

/// The store ids of the uploads among `items`, checked against this device.
fn claim_uploads(ctx: &RpcContext, items: &[RemoteAcpAttachment]) -> Result<Vec<String>, RpcErrorPayload> {
    let mut ids = Vec::new();
    for item in items {
        if let RemoteAcpAttachment::Uploaded { upload_id } = item {
            ids.push(attachments::store()?.claim(&ctx.device_id, upload_id)?.id);
        }
    }
    Ok(ids)
}

fn uploads_unsupported() -> RpcErrorPayload {
    RpcErrorPayload::new(
        ErrorCode::UnsupportedCapability,
        "attachment_unsupported_session: SSH 主机和远程端点上的会话不支持文件",
    )
}

/// Send or queue a message in a live conversation. Its uploads belong to that conversation from
/// here on; when the message is refused they can be sent again.
fn send_with_uploads<T>(
    session_id: &str,
    uploads: &[String],
    send: impl FnOnce() -> Result<T, String>,
) -> Result<T, RpcErrorPayload> {
    if uploads.is_empty() {
        return send().map_err(map_session_error);
    }
    let owner = crate::acp::upload_owner(session_id)
        .map_err(map_session_error)?
        .ok_or_else(uploads_unsupported)?;
    let store = attachments::store()?;
    let bound = store.bind(uploads, &owner)?;
    send().map_err(|error| {
        store.release(&bound);
        map_session_error(error)
    })
}

/// Start a conversation that sends `uploads` first. They are taken under a temporary owner until
/// the answer names the new conversation in `id_field`.
fn start_with_uploads(
    uploads: &[String],
    id_field: &str,
    start: impl FnOnce() -> Result<RpcResponse, RpcErrorPayload>,
) -> Result<RpcResponse, RpcErrorPayload> {
    if uploads.is_empty() {
        return start();
    }
    let store = attachments::store()?;
    let pending = attachments::Owner {
        session_id: format!("launch-{}", uuid::Uuid::new_v4()),
        ..Default::default()
    };
    let bound = store.bind(uploads, &pending)?;
    let response = start().inspect_err(|_| store.release(&bound))?;
    let started = match &response {
        RpcResponse::LaunchResult { result } => Some(result),
        RpcResponse::AcpSnapshot { session, .. } => Some(session),
        _ => None,
    };
    let session_id = started.and_then(|value| value.get(id_field)).and_then(Value::as_str);
    if let Some(owner) = session_id.and_then(|id| crate::acp::upload_owner(id).ok().flatten()) {
        store.move_session(&pending.session_id, &owner);
    }
    Ok(response)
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

fn session_json(snapshot: &crate::acp::AcpSessionSnapshot) -> Result<Value, RpcErrorPayload> {
    let mut value = to_json(snapshot)?;
    strip_desktop_only(&mut value);
    Ok(value)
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
    let kind = crate::acp::pending_permission_option_kind(session_id, request_id, option_id);
    ensure_permission_option_kind_allowed(ctx, session_id, kind.as_deref(), action)
}

fn ensure_permission_option_kind_allowed(
    ctx: &RpcContext,
    session_id: &str,
    kind: Option<&str>,
    action: &str,
) -> Result<(), RpcErrorPayload> {
    let Some(kind) = kind else {
        return Ok(());
    };
    if !is_persistent_permission_kind(kind) {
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
    let (initial, uploads) = match initial_prompt {
        Some(prompt) => {
            let prepared = prepare_attachments(ctx, &prompt.attachments)?;
            let initial = crate::acp::AcpForkPrompt { text: prompt.text, attachments: prepared.mapped };
            (Some(initial), prepared.uploads)
        }
        None => (None, Vec::new()),
    };
    if !uploads.is_empty() && crate::acp::upload_owner(session_id).map_err(map_session_error)?.is_none() {
        return Err(uploads_unsupported());
    }
    start_with_uploads(&uploads, "id", || {
        let target = crate::acp::fork_session_prepare(session_id, source_native_id, message_id, initial)
            .map_err(map_fork_error)?;
        finalize_fork_target(ctx, target)
    })
}

fn finalize_fork_target(
    ctx: &RpcContext,
    target: crate::acp::ForkTarget,
) -> Result<RpcResponse, RpcErrorPayload> {
    match target {
        crate::acp::ForkTarget::Endpoint(snapshot) => {
            let total_items = snapshot.timeline.len();
            Ok(RpcResponse::AcpSnapshot {
                session: session_json(&snapshot)?,
                has_more_history: false,
                oldest_seq: None,
                total_items: Some(total_items),
            })
        }
        crate::acp::ForkTarget::Launch(envelope) => {
            let cleanup_key = envelope
                .fork_source
                .as_ref()
                .and_then(|fork| fork.staging_id.clone())
                .or_else(|| envelope.resume_native_id.clone())
                .unwrap_or_default();
            let Some(app) = &ctx.app else {
                if !cleanup_key.is_empty() {
                    crate::acp::take_fork_attachments(&cleanup_key);
                }
                return Err(RpcErrorPayload::new(
                    ErrorCode::UnsupportedCapability,
                    "Desktop launch host is unavailable in headless test mode",
                ));
            };
            let launched = crate::commands::launch_now(app, *envelope);
            if !cleanup_key.is_empty() {
                crate::acp::take_fork_attachments(&cleanup_key);
            }
            let started = launched
                .map_err(|err| RpcErrorPayload::new(ErrorCode::InvalidRequest, err.message))?;
            let new_id = started.session_id.ok_or_else(|| {
                RpcErrorPayload::new(
                    ErrorCode::InternalError,
                    "分叉会话已创建但未返回会话编号",
                )
            })?;
            let snap = crate::acp::snapshot(&new_id).map_err(map_session_error)?;
            let total_items = snap.timeline.len();
            Ok(RpcResponse::AcpSnapshot {
                session: session_json(&snap)?,
                has_more_history: false,
                oldest_seq: None,
                total_items: Some(total_items),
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

    use super::{dispatch_rpc, RpcContext};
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

    #[test]
    fn mobile_catalog_and_new_chat_respect_desktop_tool_selection() {
        let ctx = make_ctx(setup_db_with_devices());
        let first = ctx.db.preferences().unwrap().managed_tools[0];
        ctx.db.update_preferences(|p| p.set_managed(&[first])).unwrap();
        let RpcResponse::LaunchCatalog(catalog) = super::handle_launch_catalog(&ctx).unwrap() else {
            panic!("expected a launch catalog");
        };
        assert_eq!(catalog.adapters.len(), 1);
        assert_eq!(catalog.adapters[0]["id"], first.stable_id());

        ctx.db.update_preferences(|p| p.set_managed(&[])).unwrap();
        let RpcResponse::LaunchCatalog(empty) = super::handle_launch_catalog(&ctx).unwrap() else {
            panic!("expected a launch catalog");
        };
        assert!(empty.adapters.is_empty());
        for interaction in ["acp", "terminal"] {
            let request = serde_json::from_value(json!({
                "tool_id": first.stable_id(), "interaction": interaction,
            })).unwrap();
            let error = super::handle_launch_session(&ctx, request).unwrap_err();
            assert_eq!(error.code, ErrorCode::UnsupportedCapability);
        }
    }

    fn upload_request(id: &str, name: &str, content: &[u8]) -> RpcRequest {
        use base64::Engine;
        RpcRequest::AcpAttachmentUpload {
            upload_id: id.to_owned(),
            name: name.to_owned(),
            mime_type: "text/plain".to_owned(),
            total_bytes: content.len() as u64,
            offset: 0,
            data_base64: base64::engine::general_purpose::STANDARD.encode(content),
        }
    }

    #[test]
    fn host_status_names_its_features() {
        let ctx = make_ctx(setup_db_with_devices());
        let RpcResponse::HostStatus(status) = super::handle_host_status(&ctx).unwrap() else {
            panic!("expected a host status");
        };
        assert_eq!(status.protocol, "cliora-remote-v2");
        assert_eq!(status.features, ["reply_marker", "push_preferences", "attachment_upload"]);
    }

    #[tokio::test]
    async fn push_preferences_need_control_and_a_subscription() {
        let db = setup_db_with_devices();
        let request = RpcRequest::WebPushSetPreferences { preferences: Default::default() };
        let bytes =
            serde_json::to_vec(&WireMessage::Request { id: 6, request: request.clone() }).unwrap();
        let rejection = parse_and_authorize(&db, "dev-ro", TransportKind::Lan, &bytes)
            .err()
            .expect("a read-only device is refused");
        assert_eq!(rejection.error.code, ErrorCode::ForbiddenReadOnly);
        let RpcResult::Err { error } = dispatch_rpc(make_ctx(db), request).await else {
            panic!("there is no subscription to keep the preferences with");
        };
        assert_eq!(error.code, ErrorCode::InvalidRequest);
    }

    #[tokio::test]
    async fn uploads_need_control_and_belong_to_the_device() {
        let db = setup_db_with_devices();
        for request in [
            upload_request("authz-upload", "a.log", b"abc"),
            RpcRequest::AcpAttachmentDiscard { upload_id: "authz-upload".to_owned() },
        ] {
            let action = request.method_name();
            let bytes = serde_json::to_vec(&WireMessage::Request { id: 5, request }).unwrap();
            let rejection = parse_and_authorize(&db, "dev-ro", TransportKind::Lan, &bytes)
                .err()
                .expect("a read-only device is refused");
            assert_eq!(rejection.error.code, ErrorCode::ForbiddenReadOnly);
            assert!(!rejection.disconnect);
            assert!(list_audit(&db, 10).unwrap().iter().any(|entry| {
                entry.outcome == AuditOutcome::Denied && entry.action.as_deref() == Some(action)
            }));
            assert!(parse_and_authorize(&db, "dev-ctl", TransportKind::Lan, &bytes).is_ok());
        }

        let ctx = make_ctx(db);
        let RpcResult::Ok { data: RpcResponse::AcpAttachmentUpload(done) } =
            dispatch_rpc(ctx.clone(), upload_request("authz-upload", "a.log", b"abc")).await
        else {
            panic!("expected upload progress");
        };
        assert!(done.complete && done.received_bytes == 3);
        let discard = |device: &str| {
            let ctx = RpcContext { device_id: device.to_owned(), ..ctx.clone() };
            dispatch_rpc(ctx, RpcRequest::AcpAttachmentDiscard { upload_id: "authz-upload".to_owned() })
        };
        for (device, settled) in [("another-phone", false), ("dev-ctl", true), ("dev-ctl", false)] {
            let RpcResult::Ok { data: RpcResponse::ActionAck(ack) } = discard(device).await else {
                panic!("expected an acknowledgement");
            };
            assert_eq!((ack.settled, ack.already_settled), (settled, !settled), "{device}");
        }
    }

    #[tokio::test]
    async fn a_launch_checks_its_uploads_before_it_starts_anything() {
        let ctx = make_ctx(setup_db_with_devices());
        let tool = ctx.db.preferences().unwrap().managed_tools[0].stable_id();
        dispatch_rpc(ctx.clone(), upload_request("launch-upload", "a.log", b"abc")).await;
        let launch = |uploads: Vec<&str>, target: Option<&str>| {
            let attachments: Vec<_> = uploads.iter().map(|id| json!({ "type": "uploaded", "upload_id": id })).collect();
            let request = serde_json::from_value(json!({
                "tool_id": tool, "interaction": "acp", "target_id": target, "initial_attachments": attachments,
            }))
            .unwrap();
            super::handle_launch_session(&ctx, request).unwrap_err()
        };
        assert_eq!(launch(vec!["never-uploaded"], None).code, ErrorCode::NotFound);
        let ssh = launch(vec!["launch-upload"], Some("some-ssh-host"));
        assert_eq!(ssh.code, ErrorCode::UnsupportedCapability);
        assert!(ssh.message.starts_with("attachment_unsupported_session"), "{}", ssh.message);
        let many = launch(vec!["launch-upload"; 9], None);
        assert!(many.message.starts_with("attachment_limit"), "{}", many.message);
        // Every refusal gave the upload back: it can still be removed.
        let RpcResult::Ok { data: RpcResponse::ActionAck(ack) } =
            dispatch_rpc(ctx.clone(), RpcRequest::AcpAttachmentDiscard { upload_id: "launch-upload".to_owned() }).await
        else {
            panic!("expected an acknowledgement");
        };
        assert!(ack.settled);
    }

    /// A custom agent is a real process; this one is a shell script that keeps the prompt it got.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_custom_agent_receives_the_files_of_a_new_conversation() {
        let temp = tempfile::tempdir().unwrap();
        let received = temp.path().join("prompt.json");
        let script = temp.path().join("agent.sh");
        std::fs::write(
            &script,
            r#"while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) echo '{"jsonrpc":"2.0","id":'"$id"',"result":{"protocolVersion":1,"agentCapabilities":{}}}' ;;
    *'"method":"session/new"'*) echo '{"jsonrpc":"2.0","id":'"$id"',"result":{"sessionId":"custom-1"}}' ;;
    *'"method":"session/prompt"'*) printf '%s' "$line" > "$1"; echo '{"jsonrpc":"2.0","id":'"$id"',"result":{"stopReason":"end_turn"}}' ;;
  esac
done
"#,
        )
        .unwrap();
        let ctx = make_ctx(setup_db_with_devices());
        let agent = crate::acp::custom_agents::save(
            &ctx.db,
            serde_json::from_value(json!({
                "name": "Script", "command": "/bin/sh", "enabled": true, "confirmed": true,
                "args": [script.display().to_string(), received.display().to_string()],
            }))
            .unwrap(),
        )
        .unwrap();
        dispatch_rpc(ctx.clone(), upload_request("custom-upload", "报告 1.log", b"abc")).await;
        let request = || -> mobile_protocol::RemoteLaunchRequest {
            serde_json::from_value(json!({
                "tool_id": format!("{}{}", crate::acp::custom_agents::CUSTOM_TOOL_ID_PREFIX, agent.id),
                "interaction": "acp", "directory": temp.path(), "initial_prompt": "看这个文件",
                "initial_attachments": [{ "type": "uploaded", "upload_id": "custom-upload" }],
            }))
            .unwrap()
        };
        let uploads = super::claim_uploads(&ctx, &request().initial_attachments).unwrap();
        let start = || {
            super::start_with_uploads(&uploads, "sessionId", || {
                let (envelope, binding) = super::build_launch_envelope_with_workspace(&ctx, request())?;
                super::launch_custom_agent(&ctx, &agent.id, envelope, binding)
            })
        };
        let RpcResponse::LaunchResult { result } = start().unwrap() else {
            panic!("expected a launch result");
        };
        let session = result["sessionId"].as_str().unwrap();
        for _ in 0..500 {
            if received.exists() && crate::acp::snapshot(session).is_ok_and(|snap| snap.state == "ready") {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let prompt: serde_json::Value = serde_json::from_slice(&std::fs::read(&received).unwrap()).unwrap();
        let blocks = prompt["params"]["prompt"].as_array().unwrap();
        assert_eq!(blocks[0]["text"], "看这个文件");
        assert_eq!((&blocks[1]["type"], &blocks[1]["name"]), (&json!("resource_link"), &json!("报告 1.log")));
        // The phone did not see the answer and launches again: no second conversation.
        assert_eq!(start().unwrap_err().code, ErrorCode::Conflict);
        crate::acp::close(session).unwrap();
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
                turn_id: None,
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

    #[tokio::test]
    async fn prompts_list_and_get_are_readonly_detect_secret_refs_without_decrypting() {
        let db = setup_db_with_devices();
        let secret_uuid = "11111111-1111-4111-8111-111111111111";
        let secret_placeholder = format!("{{{{cliora-secret:{secret_uuid}}}}}");
        let padding = "x".repeat(200);
        let secret_body = format!("Deploy with care. {padding} Token: {secret_placeholder}");

        let plain = crate::prompts::save(
            &db,
            &crate::prompts::PromptDraft {
                id: None,
                title: "Code Review".to_owned(),
                body: "Review all changed hunks for edge cases.".to_owned(),
                scope: crate::prompts::PromptScope::Global,
                tags: vec!["review".to_owned()],
                expected_version: None,
            },
        )
        .expect("save plain prompt");
        let with_secret = crate::prompts::save(
            &db,
            &crate::prompts::PromptDraft {
                id: None,
                title: "Deploy Prod".to_owned(),
                body: secret_body.clone(),
                scope: crate::prompts::PromptScope::Global,
                tags: vec!["ops".to_owned()],
                expected_version: None,
            },
        )
        .expect("save secret-ref prompt");

        // Both PromptsList and PromptsGet are ReadOnly and allowed for readonly + control devices.
        let list_wire = serde_json::to_vec(&WireMessage::Request {
            id: 401,
            request: RpcRequest::PromptsList {
                query: None,
                limit: Some(20),
            },
        })
        .unwrap();
        assert!(parse_and_authorize(&db, "dev-ro", TransportKind::Lan, &list_wire).is_ok());
        assert!(parse_and_authorize(&db, "dev-ctl", TransportKind::Lan, &list_wire).is_ok());

        let get_wire = serde_json::to_vec(&WireMessage::Request {
            id: 402,
            request: RpcRequest::PromptsGet {
                id: with_secret.id.clone(),
            },
        })
        .unwrap();
        assert!(parse_and_authorize(&db, "dev-ro", TransportKind::Lan, &get_wire).is_ok());

        let ctx = make_ctx(Arc::clone(&db));

        // PromptsList returns accurate `has_secret_refs` even when the secret ref appears past char 160.
        match dispatch_rpc(
            ctx.clone(),
            RpcRequest::PromptsList {
                query: None,
                limit: None,
            },
        )
        .await
        {
            RpcResult::Ok {
                data: RpcResponse::PromptsList { items, total },
            } => {
                assert_eq!(total, 2);
                assert_eq!(items.len(), 2);
                let plain_item = items.iter().find(|i| i.id == plain.id).expect("plain item");
                assert!(!plain_item.has_secret_refs);
                let sec_item = items
                    .iter()
                    .find(|i| i.id == with_secret.id)
                    .expect("secret item");
                assert!(
                    sec_item.has_secret_refs,
                    "has_secret_refs must inspect full body beyond 160-char preview"
                );
            }
            other => panic!("expected PromptsList, got {other:?}"),
        }

        // Filtered query matches by title.
        match dispatch_rpc(
            ctx.clone(),
            RpcRequest::PromptsList {
                query: Some("deploy".to_owned()),
                limit: Some(10),
            },
        )
        .await
        {
            RpcResult::Ok {
                data: RpcResponse::PromptsList { items, total },
            } => {
                assert_eq!(total, 1);
                assert_eq!(items[0].id, with_secret.id);
            }
            other => panic!("expected filtered PromptsList, got {other:?}"),
        }

        // PromptsGet returns raw template with unresolved placeholder intact.
        match dispatch_rpc(
            ctx.clone(),
            RpcRequest::PromptsGet {
                id: with_secret.id.clone(),
            },
        )
        .await
        {
            RpcResult::Ok {
                data: RpcResponse::PromptsGet(doc),
            } => {
                assert_eq!(doc.id, with_secret.id);
                assert_eq!(doc.body, secret_body);
                assert!(doc.body.contains(&secret_placeholder));
                assert!(doc.has_secret_refs);
            }
            other => panic!("expected PromptsGet, got {other:?}"),
        }

        // Missing or empty prompt ID errors map cleanly.
        match dispatch_rpc(
            ctx.clone(),
            RpcRequest::PromptsGet {
                id: "no-such-prompt".to_owned(),
            },
        )
        .await
        {
            RpcResult::Err { error } => assert_eq!(error.code, ErrorCode::NotFound),
            other => panic!("expected NotFound, got {other:?}"),
        }
        match dispatch_rpc(
            ctx,
            RpcRequest::PromptsGet {
                id: "   ".to_owned(),
            },
        )
        .await
        {
            RpcResult::Err { error } => assert_eq!(error.code, ErrorCode::InvalidRequest),
            other => panic!("expected InvalidRequest, got {other:?}"),
        }
    }

    #[test]
    fn batch_permission_isolates_failures_and_returns_sanitized_per_item_results() {
        use mobile_protocol::{BatchPermissionDecision, BatchPermissionItemStatus};

        let decisions = vec![
            BatchPermissionDecision {
                request_id: "req-fail".to_owned(),
                option_id: Some("allow_once".to_owned()),
                cancelled: false,
            },
            BatchPermissionDecision {
                request_id: "req-ok".to_owned(),
                option_id: Some("allow_once".to_owned()),
                cancelled: false,
            },
            BatchPermissionDecision {
                request_id: "req-already".to_owned(),
                option_id: Some("allow_once".to_owned()),
                cancelled: false,
            },
            BatchPermissionDecision {
                request_id: "req-cancel-ok".to_owned(),
                option_id: None,
                cancelled: true,
            },
        ];

        let mut seen = Vec::new();
        let ack = super::execute_batch_permission_decisions(
            decisions,
            || true,
            |req_id, opt| {
                seen.push((req_id.to_owned(), opt.map(str::to_owned)));
                match req_id {
                    "req-fail" => Err(
                        "权限选项非法\n含敏感占位符 {{cliora-secret:11111111-2222-3333-4444-555555555555}}".to_owned(),
                    ),
                    "req-ok" => Ok(()),
                    "req-already" => Err("该权限请求已处理".to_owned()),
                    "req-cancel-ok" => {
                        assert!(opt.is_none());
                        Ok(())
                    }
                    other => panic!("unexpected request_id {other}"),
                }
            },
        );

        // Single failure at index 0 must not interrupt remaining valid items.
        assert_eq!(seen.len(), 4);
        assert!(ack.settled);
        assert!(!ack.already_settled);
        let results = ack.batch_results.expect("batch_results present");
        assert_eq!(results.len(), 4);

        assert_eq!(results[0].request_id, "req-fail");
        assert_eq!(results[0].status, BatchPermissionItemStatus::Failed);
        let err = results[0].error.as_deref().expect("sanitized error");
        assert!(!err.contains("{{cliora-secret:"));
        assert!(!err.contains('\n'));
        assert!(err.contains("[redacted]"));

        assert_eq!(results[1].request_id, "req-ok");
        assert_eq!(results[1].status, BatchPermissionItemStatus::Settled);
        assert!(results[1].error.is_none());

        assert_eq!(results[2].request_id, "req-already");
        assert_eq!(results[2].status, BatchPermissionItemStatus::AlreadySettled);
        assert!(results[2].error.is_none());

        assert_eq!(results[3].request_id, "req-cancel-ok");
        assert_eq!(results[3].status, BatchPermissionItemStatus::Settled);
        assert!(results[3].error.is_none());
    }

    #[tokio::test]
    async fn batch_permission_rejects_readonly_device_before_settling() {
        use mobile_protocol::BatchPermissionDecision;

        let db = setup_db_with_devices();
        let ro_ctx = RpcContext {
            db: Arc::clone(&db),
            app: None,
            device_id: "dev-ro".to_owned(),
            device_name: "ReadonlyPhone".to_owned(),
            transport: TransportKind::Lan,
        };

        let result = dispatch_rpc(
            ro_ctx,
            RpcRequest::AcpRespondBatchPermission {
                session_id: "sess-1".to_owned(),
                decisions: vec![BatchPermissionDecision {
                    request_id: "req-1".to_owned(),
                    option_id: Some("allow_once".to_owned()),
                    cancelled: false,
                }],
            },
        )
        .await;

        match result {
            RpcResult::Err { error } => {
                assert_eq!(error.code, ErrorCode::ForbiddenReadOnly);
            }
            other => panic!("expected ForbiddenReadOnly, got {other:?}"),
        }

        let audits = list_audit(&db, 10).unwrap();
        assert!(audits.iter().any(|entry| {
            entry.event_kind == AuditEventKind::ForbiddenRejected
                && entry.outcome == AuditOutcome::Denied
                && entry.reason_code == Some(ErrorCode::ForbiddenReadOnly)
        }));
    }

    #[test]
    fn batch_permission_precheck_blocks_persistent_option_when_high_risk_locked() {
        let db = setup_db_with_devices();
        let ctx = make_ctx(Arc::clone(&db));

        // Ordinary allow_once passes pre-check while persistent rules are locked.
        assert!(super::ensure_permission_option_kind_allowed(
            &ctx,
            "sess-1",
            Some("allow_once"),
            "acp_respond_batch_permission",
        )
        .is_ok());

        // Persistent allow_always is rejected with ForbiddenHighRiskLocked and audited.
        let err = super::ensure_permission_option_kind_allowed(
            &ctx,
            "sess-1",
            Some("allow_always"),
            "acp_respond_batch_permission",
        )
        .expect_err("persistent option must be rejected when allow_persistent_rules=false");
        assert_eq!(err.code, ErrorCode::ForbiddenHighRiskLocked);

        let audits = list_audit(&db, 10).unwrap();
        assert!(audits.iter().any(|entry| {
            entry.event_kind == AuditEventKind::ForbiddenRejected
                && entry.outcome == AuditOutcome::Denied
                && entry.reason_code == Some(ErrorCode::ForbiddenHighRiskLocked)
        }));
    }

}
