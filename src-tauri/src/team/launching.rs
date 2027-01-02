//! Launch only the local member the user configured. Never attach a token to
//! an unrelated session or apply an automatic project profile for a team.

use super::*;
use crate::acp::AcpPermissionProfile;
use crate::adapters::{LaunchForm, LaunchMode, Registry};
use crate::launch::{InteractionMode, LaunchEnvelope, WorktreeIntent};

pub(crate) fn validate_desktop_team(input: &CreateTeamInput) -> Result<(), String> {
    let workspace = std::path::Path::new(input.workspace_dir.trim());
    if input
        .project_id
        .as_deref()
        .is_some_and(|id| id.starts_with("remote:"))
        || !workspace.is_absolute()
        || !workspace.is_dir()
    {
        return Err("请选择存在的本机工作目录".into());
    }
    if input.members.iter().filter(|m| m.is_lead).count() != 1 {
        return Err("团队需要指定一名负责人".into());
    }
    if input.tasks.is_empty() && input.goal.trim().is_empty() {
        return Err("请先填写团队目标或添加初始任务".into());
    }
    if input.name.trim().len() > 200 || input.goal.trim().len() > 4096 {
        return Err("团队名称或目标过长，请精简后再试".into());
    }
    if input.members.iter().any(|m| {
        m.name.trim().len() > 120 || m.role.trim().len() > 64 || m.role_prompt.trim().len() > 4096
    }) {
        return Err("成员名称、角色或角色说明过长，请精简后再试".into());
    }
    if let Some(base_ref) = input.base_ref.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if base_ref.len() > 256 || base_ref.chars().any(char::is_control) {
            return Err("工作树基点引用无效".into());
        }
    }
    crate::acp::validate_team_attachments(&input.initial_attachments)?;
    Ok(())
}

/// Trusted internal launch specification built by `team_recover` for one
/// interrupted member. Carries fresh ephemeral IPC credentials and saved
/// recovery anchors without exposing them to external `validate_launch`.
#[derive(Clone, Debug)]
pub struct RecoveryLaunchSpec {
    pub team: TeamRecord,
    pub member: TeamMemberRecord,
    pub context: MemberLaunchContext,
    pub directory: String,
    pub profile: AcpPermissionProfile,
    pub native_session_id: Option<String>,
    pub account_id: Option<String>,
    pub context_id: Option<String>,
    pub protocol: crate::acp::ProtocolPreference,
    pub saved_session: Option<crate::workbench_restore::SavedSession>,
}

#[derive(Clone, Debug)]
pub struct RecoveryLaunchOutcome {
    pub session_id: String,
    pub native_session_id: Option<String>,
    pub directory: String,
    pub interaction: InteractionMode,
    pub resumed_native: bool,
    pub detail: Option<String>,
}

pub trait MemberRecoveryLauncher {
    fn launch_member(
        &self,
        spec: &RecoveryLaunchSpec,
        attempt_native_resume: bool,
    ) -> Result<RecoveryLaunchOutcome, String>;

    fn bind_member(
        &self,
        db: &Arc<Database>,
        spec: &RecoveryLaunchSpec,
        outcome: &RecoveryLaunchOutcome,
    ) -> Result<TeamMemberRecord, String> {
        bind_launched(
            db,
            &spec.context,
            &outcome.session_id,
            &outcome.directory,
            outcome.interaction,
            spec.profile,
        )
    }
}

pub(crate) fn parse_protocol_preference(raw: Option<&str>) -> crate::acp::ProtocolPreference {
    match raw.map(str::trim) {
        Some("auto") => crate::acp::ProtocolPreference::Auto,
        _ => crate::acp::ProtocolPreference::V1Only,
    }
}

pub(crate) fn validate_launch(
    db: &Database,
    team_id: &str,
    member_id: &str,
    envelope: &LaunchEnvelope,
) -> Result<AcpPermissionProfile, String> {
    let team = store::get_team(db, team_id)?;
    let member = store::get_member(db, member_id)?;
    let request = &envelope.request;
    if !team.status.is_live() || member.team_id != team_id || member.session_id.is_some() {
        return Err("团队已结束、成员不属于此团队或成员已有会话".into());
    }
    if request.project_id != team.project_id
        || request
            .project_id
            .as_deref()
            .is_some_and(|id| id.starts_with("remote:"))
        || request.remote_intent.is_some()
        || request.resume_latest
        || request.session_id.is_some()
        || envelope.resume_native_id.is_some()
        || envelope.fork_source.is_some()
        || envelope.acp_terminal_login
        || request.initial_prompt.is_some()
        || !envelope.initial_attachments.is_empty()
    {
        return Err("团队成员只能在选定的本机工作区启动新会话".into());
    }
    if request.tool_id != member.tool_id
        || !Registry::builtins()
            .get(&request.tool_id)
            .is_some_and(|adapter| adapter.launch_form() == LaunchForm::Terminal)
    {
        return Err("成员的 CLI 不匹配或不支持团队会话".into());
    }
    let interaction = match member.launch_mode {
        MemberLaunchMode::Acp => InteractionMode::Acp,
        MemberLaunchMode::Terminal => InteractionMode::Terminal,
    };
    let profile =
        AcpPermissionProfile::parse(&member.permission_profile).ok_or("成员权限档位无效")?;
    let mode = if profile == AcpPermissionProfile::AutoYolo {
        LaunchMode::Yolo
    } else {
        LaunchMode::Normal
    };
    if request.interaction != Some(interaction) || request.mode != mode {
        return Err("启动方式或权限档位与团队成员设置不一致".into());
    }
    let directory = member
        .worktree_path
        .as_deref()
        .unwrap_or(&team.workspace_dir)
        .trim();
    let intent = if member.shared_directory || member.worktree_path.is_some() {
        WorktreeIntent::Given
    } else {
        WorktreeIntent::Explicit
    };
    if request.directory.as_deref().unwrap_or("").trim() != directory
        || envelope.worktree_intent != intent
    {
        return Err("请使用团队成员已选定的工作目录与工作树".into());
    }
    Ok(profile)
}

pub(crate) fn bind_launched(
    db: &Arc<Database>,
    context: &MemberLaunchContext,
    session_id: &str,
    directory: &str,
    interaction: InteractionMode,
    profile: AcpPermissionProfile,
) -> Result<TeamMemberRecord, String> {
    // Apply the permission setting before binding can trigger the first turn.
    // A failed launch must not leave a live, unowned session in the workbench.
    let result = (|| {
        if interaction == InteractionMode::Acp {
            let activity = crate::acp::team_session_activity(session_id).ok_or("团队会话已断开")?;
            if matches!(activity.state, "failed" | "closed" | "stopping") {
                return Err("团队会话已结束".into());
            }
            if profile == AcpPermissionProfile::WorkspaceSafe {
                crate::acp::set_permission_profile(session_id, profile)?;
            }
        } else if !crate::session_host::is_live_local_session(session_id) {
            return Err("本机终端会话已结束".into());
        }
        bind_member_session(
            db,
            &context.team_id,
            &context.member_id,
            session_id,
            Some(&context.token),
            Some(directory),
        )
    })();
    if result.is_err() {
        close_session(db, session_id, interaction);
    }
    result
}

fn close_session(db: &Database, session_id: &str, interaction: InteractionMode) {
    match interaction {
        InteractionMode::Acp => {
            let _ = crate::acp::close(session_id);
        }
        InteractionMode::Terminal => {
            let _ = crate::session_host::close(session_id);
        }
    }
    let _ = crate::workbench_restore::forget(db, session_id);
}

pub(super) fn close_member(db: &Database, member: &TeamMemberRecord) {
    if let Some(session) = member.session_id.as_deref() {
        let interaction = match member.launch_mode {
            MemberLaunchMode::Acp => InteractionMode::Acp,
            MemberLaunchMode::Terminal => InteractionMode::Terminal,
        };
        close_session(db, session, interaction);
    }
}
