import { useMemo, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import { Button } from '../../../components/ui';
import { formatFailure } from '../../../lib/feedback';
import { agentTeam } from '../../../lib/native';
import { displayPath } from '../../../lib/paths';
import type { AcpSessionSnapshot, AcpTimelineItem } from '../../../types/acp';
import type { WorkbenchSession } from '../../../types/launch';
import type { AdapterDescriptor } from '../../../types/native';
import type { TeamMemberRecord, TeamRecord, TeamTaskRow } from '../../../types/team';
import type { GlobalInboxItem } from '../../sessions/GlobalInboxPopover';
import { AcpRequestContent } from '../../sessions/acp/AcpRequestContent';
import { hideSecrets } from '../../sessions/acp/requestSecrets';
import { toolDetail } from '../../sessions/acp/toolTitle';
import type { SessionsRead } from '../../sessions/compare/compareWorkspaceModel';
import { inlineActions, jumpReason, requestKindLabel } from '../../sessions/inboxDecision';
import { TeamMemberStats } from '../TeamCoordination';
import { TeamTerminalHelp } from '../TeamTerminalHelp';
import { isTeamRestartInterrupted, resolveMemberDisplayState } from '../teamModel';
import type { TeamStarts } from './TeamMembers';
import { resolveTeamMemberDirectory } from './workspaceModel';
import styles from '../TeamWorkspace.module.css';

const MAX_TIMELINE_ENTRIES = 40;

type Props = {
  team: TeamRecord;
  member: TeamMemberRecord;
  tools: readonly AdapterDescriptor[];
  tasks: readonly TeamTaskRow[];
  starts: TeamStarts;
  session?: WorkbenchSession | null;
  sessionsRead: SessionsRead;
  snapshot?: AcpSessionSnapshot;
  approvals: readonly GlobalInboxItem[];
  readOnly: boolean;
  busy: string;
  onFocusSession: (sessionId: string) => void;
  onViewChanges: (memberId: string) => void;
  onReviewDirectory: (directory: string, title?: string) => void;
  onEditMember: (memberId: string) => void;
  onStartMember: (member: TeamMemberRecord) => void;
  onRecoverMember?: (memberId: string) => void;
  onStopMember: (member: TeamMemberRecord) => void;
  onOpenTask: (taskId: string) => void;
  onSendMessage: (memberId: string, body: string) => Promise<void>;
  onDecideApproval?: (item: GlobalInboxItem, decision: 'approve' | 'deny') => void;
  onOpenApprovalRequest: (item: GlobalInboxItem) => void;
};

function renderTimelineEntry(item: AcpTimelineItem, t: ReturnType<typeof useTranslation>['t']) {
  if (item.kind === 'message') {
    const clean = hideSecrets(item.text).text;
    const isUser = item.role === 'user';
    return (
      <li key={item.id} className={styles.inspectorMsg} data-role={item.role}>
        <span className={styles.inspectorMsgRole}>
          {isUser ? t('sessions.teamYou') : t('sessions.teamInspectorAgent')}
        </span>
        <p className={styles.prose}>{clean}</p>
      </li>
    );
  }
  if (item.kind === 'tool') {
    const detail = toolDetail(item);
    return (
      <li key={item.id} className={styles.inspectorTool} data-status={item.status}>
        <Icon name={item.toolKind === 'execute' ? 'terminal' : 'tool'} size={13} />
        <span className={styles.inspectorToolText} title={hideSecrets(detail.text).text}>
          {hideSecrets(detail.text || item.title || item.toolKind).text}
        </span>
        <span className={styles.quiet}>{item.status}</span>
      </li>
    );
  }
  return null;
}

/**
 * Right-hand inspector drawer for a single team member (R2, R6):
 * displays live ACP conversation stream + blocking approvals + direct follow-up,
 * or human-friendly terminal status + one-click task dispatch nudge.
 */
export function TeamMemberInspector({
  team,
  member,
  tools,
  tasks,
  starts,
  session,
  sessionsRead,
  snapshot,
  approvals,
  readOnly,
  busy,
  onFocusSession,
  onViewChanges,
  onReviewDirectory,
  onEditMember,
  onStartMember,
  onRecoverMember,
  onStopMember,
  onOpenTask,
  onSendMessage,
  onDecideApproval,
  onOpenApprovalRequest,
}: Props) {
  const { t } = useTranslation();
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [nudging, setNudging] = useState(false);
  const [nudgeFeedback, setNudgeFeedback] = useState('');
  const [nudgeError, setNudgeError] = useState('');

  const teamInterrupted = isTeamRestartInterrupted(team);
  const starting = starts.busy.has(member.id);
  const displayState = resolveMemberDisplayState({
    member,
    teamInterrupted,
    session,
    sessionsRead,
    snapshot,
  });
  const toolName = tools.find((item) => item.id === member.toolId)?.name ?? member.toolId;
  const directory = resolveTeamMemberDirectory(team, member);

  const memberTasks = useMemo(
    () => tasks.filter((task) => task.claimedByMemberId === member.id || task.assignedMemberId === member.id),
    [tasks, member.id],
  );
  const activeTask = memberTasks.find((task) => task.status === 'in_progress' || task.status === 'verifying')
    ?? memberTasks[0] ?? null;

  const recentTimeline = useMemo(() => {
    if (!snapshot?.timeline.length) return [];
    return snapshot.timeline
      .filter((item) => (item.kind === 'message' && item.text.trim().length > 0) || item.kind === 'tool')
      .slice(-MAX_TIMELINE_ENTRIES);
  }, [snapshot]);

  const memberApprovals = useMemo(
    () => (member.sessionId ? approvals.filter((item) => item.sessionId === member.sessionId) : []),
    [approvals, member.sessionId],
  );

  async function submitDirectMessage() {
    const trimmed = replyText.trim();
    if (!trimmed || sending || readOnly) return;
    setSending(true);
    try {
      await onSendMessage(member.id, trimmed);
      setReplyText('');
    } finally {
      setSending(false);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submitDirectMessage();
    }
  }

  async function handleNudgeTerminal() {
    if (nudging || readOnly) return;
    setNudging(true);
    setNudgeFeedback('');
    setNudgeError('');
    try {
      await agentTeam.nudgeTerminalMember(team.id, member.id, activeTask?.id ?? null);
      setNudgeFeedback(t('sessions.teamTerminalNudgeSent'));
    } catch (reason) {
      setNudgeError(formatFailure(reason, t('sessions.teamActionFailed'), ''));
    } finally {
      setNudging(false);
    }
  }

  const canRecover = displayState === 'interrupted_resumable' && !!onRecoverMember && !readOnly;

  return (
    <div className={styles.memberInspector} data-team-member-inspector={member.id}>
      <div className={styles.inspectorHeader}>
        <div className={styles.inspectorIdentity}>
          <ToolIcon toolId={member.toolId} size={20} />
          <div>
            <div className={styles.inspectorNameRow}>
              <strong>{member.name}</strong>
              {member.isLead && <span className={styles.memberLead}>{t('sessions.teamLeadBadge')}</span>}
            </div>
            <p className={styles.quiet}>
              {toolName} · {t(member.launchMode === 'acp' ? 'sessions.acpModeChat' : 'sessions.acpModeTerminal')}
              {member.model ? ` · ${member.model}` : ''}
              {' · '}
              {t(`sessions.acpPermissionProfile_${member.permissionProfile}`, { defaultValue: member.permissionProfile })}
            </p>
          </div>
        </div>

        <div className={styles.actions}>
          {member.sessionId && (
            <Button
              size="sm"
              variant="secondary"
              icon={<Icon name="maximize" size={13} />}
              data-team-inspector-fullscreen=""
              onClick={() => onFocusSession(member.sessionId!)}
            >
              {t('sessions.teamInspectorOpenFullscreen')}
            </Button>
          )}
          {canRecover && (
            <Button
              size="sm"
              variant="primary"
              disabled={!!busy}
              loading={busy === 'recover:' + member.id}
              onClick={() => onRecoverMember(member.id)}
            >
              {t('sessions.teamRecoverMemberAction')}
            </Button>
          )}
          {!member.sessionId && !canRecover && !readOnly && (
            <Button size="sm" variant="primary" loading={starting} onClick={() => onStartMember(member)}>
              {t('sessions.teamLaunchMember')}
            </Button>
          )}
          <Button size="sm" variant="ghost" icon={<Icon name="gitCompare" size={13} />} onClick={() => onViewChanges(member.id)}>
            {t('sessions.teamInspectDiff')}
          </Button>
          {directory && (
            <Button
              size="sm"
              variant="ghost"
              icon={<Icon name="arrowUpRight" size={13} />}
              onClick={() => onReviewDirectory(directory, `${team.name} · ${member.name}`)}
            >
              {t('sessions.teamReviewTwiglane')}
            </Button>
          )}
          {!readOnly && (
            <Button size="sm" variant="ghost" icon={<Icon name="pencil" size={13} />} onClick={() => onEditMember(member.id)}>
              {t('sessions.teamEditMember')}
            </Button>
          )}
          {member.sessionId && !readOnly && (
            <Button size="sm" variant="ghost" disabled={!!busy} loading={busy === 'stop:' + member.id} onClick={() => onStopMember(member)}>
              {t('sessions.teamStopMember')}
            </Button>
          )}
        </div>
      </div>

      {activeTask && (
        <div className={styles.inspectorCurrentTask}>
          <span className={styles.quiet}>{t('sessions.teamInspectorCurrentTask')}</span>
          <button type="button" className={styles.link} onClick={() => onOpenTask(activeTask.id)}>
            {activeTask.title}
          </button>
          <span className={styles.quiet}>· {t(`sessions.teamTaskStatus_${activeTask.status}`)}</span>
        </div>
      )}

      {memberApprovals.length > 0 && (
        <div className={styles.inspectorApprovals} data-team-inspector-approvals="">
          {memberApprovals.map((item) => {
            const actions = inlineActions(onDecideApproval ? item.request : undefined);
            const hint = jumpReason(item.request);
            return (
              <div key={item.id} className={styles.inspectorApprovalCard}>
                <strong>{item.request ? t(requestKindLabel(item.request)) : item.detail}</strong>
                {hint && <p className={styles.quiet} data-team-jump-only="">{t(hint)}</p>}
                <AcpRequestContent request={item.request} compact />
                <div className={styles.actions}>
                  <Button size="sm" variant="ghost" onClick={() => onOpenApprovalRequest(item)}>
                    {t('sessions.teamJumpToSession')}
                  </Button>
                  {(['deny', 'approve'] as const).map((decision) => actions[decision] && onDecideApproval && (
                    <Button
                      key={decision}
                      size="sm"
                      variant={decision === 'deny' ? 'ghost' : 'secondary'}
                      disabled={!!busy}
                      loading={busy === decision + item.id}
                      onClick={() => onDecideApproval(item, decision)}
                    >
                      {t(decision === 'deny' ? 'sessions.inboxInlineDeny' : 'sessions.inboxInlineApprove')}
                    </Button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {member.launchMode === 'acp' ? (
        <div className={styles.inspectorStreamWrap} data-team-inspector-stream="">
          {recentTimeline.length > 0 ? (
            <ul className={styles.inspectorTimeline}>
              {recentTimeline.map((item) => renderTimelineEntry(item, t))}
            </ul>
          ) : (
            <p className={styles.note}>
              {member.sessionId
                ? t('sessions.teamInspectorStreamEmpty')
                : displayState === 'interrupted_resumable'
                  ? t('sessions.teamMemberInterruptedHint')
                  : t('sessions.teamInspectorNotRunning')}
            </p>
          )}
          {!readOnly && (
            <div className={styles.inspectorReply}>
              <textarea
                rows={2}
                value={replyText}
                aria-label={t('sessions.teamInspectorReplyPlaceholder', { name: member.name })}
                placeholder={t('sessions.teamInspectorReplyPlaceholder', { name: member.name })}
                data-team-inspector-reply=""
                onChange={(event) => setReplyText(event.currentTarget.value)}
                onKeyDown={handleKeyDown}
              />
              <Button
                size="sm"
                variant="secondary"
                disabled={!replyText.trim() || sending || !!busy}
                loading={sending}
                data-team-inspector-send=""
                onClick={() => void submitDirectMessage()}
              >
                {t('sessions.teamMailboxSend')}
              </Button>
            </div>
          )}
        </div>
      ) : (
        <TeamTerminalHelp
          onNudge={!readOnly && member.sessionId ? () => void handleNudgeTerminal() : undefined}
          nudging={nudging}
          canNudge={!!member.sessionId && !busy}
          nudgeFeedback={nudgeFeedback}
          nudgeError={nudgeError}
        />
      )}

      <details className={styles.context}>
        <summary>{t('sessions.teamMemberMore')}</summary>
        {member.role && <p>{member.role}</p>}
        <p>{displayPath(directory)}</p>
        <TeamMemberStats member={member} />
      </details>
    </div>
  );
}
