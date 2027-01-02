import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import { Button, IconButton } from '../../../components/ui';
import type { AcpSessionSnapshot } from '../../../types/acp';
import type { WorkbenchSession } from '../../../types/launch';
import type { AdapterDescriptor } from '../../../types/native';
import type { TeamMemberRecord, TeamRecord, TeamTaskRow } from '../../../types/team';
import { hideSecrets } from '../../sessions/acp/requestSecrets';
import { toolDetail } from '../../sessions/acp/toolTitle';
import { latestCommand, latestReply, type SessionsRead } from '../../sessions/compare/compareWorkspaceModel';
import {
  isTeamRestartInterrupted, resolveMemberDisplayState, type MemberDisplayState,
} from '../teamModel';
import type { TeamStarts } from './TeamMembers';
import type { StateTone } from './TeamTaskList';
import type { TeamMemberChangeStats } from './workspaceModel';
import styles from '../TeamWorkspace.module.css';

function displayStateTone(state: MemberDisplayState): StateTone {
  if (state === 'busy') return 'live';
  if (state === 'waiting_approval' || state === 'interrupted_resumable' || state === 'paused') return 'wait';
  if (state === 'failed') return 'bad';
  return 'quiet';
}

function activeToolSummary(snapshot: AcpSessionSnapshot | undefined): string | null {
  if (!snapshot) return null;
  for (let i = snapshot.timeline.length - 1; i >= 0; i -= 1) {
    const item = snapshot.timeline[i];
    if (item.kind === 'tool' && (item.status === 'in_progress' || item.status === 'pending')) {
      const detail = toolDetail(item);
      return hideSecrets(detail.text || item.title || item.toolKind).text;
    }
  }
  return null;
}

function activeTaskForMember(memberId: string, tasks: readonly TeamTaskRow[]): TeamTaskRow | null {
  const claimed = tasks.find(
    (task) => (task.status === 'in_progress' || task.status === 'verifying' || task.status === 'waiting_human')
      && task.claimedByMemberId === memberId,
  );
  if (claimed) return claimed;
  return tasks.find(
    (task) => (task.status === 'in_progress' || task.status === 'verifying' || task.status === 'ready')
      && task.assignedMemberId === memberId,
  ) ?? null;
}

type Props = {
  team: TeamRecord;
  members: readonly TeamMemberRecord[];
  tasks: readonly TeamTaskRow[];
  totalTasks: number;
  tools: readonly AdapterDescriptor[];
  starts: TeamStarts;
  sessionsById?: ReadonlyMap<string, WorkbenchSession>;
  sessionsRead: SessionsRead;
  snapshotOf: (sessionId: string | null | undefined) => AcpSessionSnapshot | undefined;
  changesByMember: Readonly<Record<string, TeamMemberChangeStats>>;
  readOnly: boolean;
  busy: string;
  selectedMemberId: string | null;
  onPreviewMember: (memberId: string) => void;
  onOpenTask: (taskId: string) => void;
  onViewMemberChanges: (memberId: string) => void;
  onFocusSession: (sessionId: string) => void;
  onStartMember: (member: TeamMemberRecord) => void;
  onRecoverMember?: (memberId: string) => void;
  onStopMember: (member: TeamMemberRecord) => void;
  onEditMember: (memberId: string) => void;
  onAddMember: () => void;
};

/**
 * Real-time member situational awareness grid shown inside the Overview cockpit (R2).
 * Subscribes indirectly to 200ms-throttled ACP snapshots and on-demand directory change stats.
 */
export const TeamLiveRoster = memo(function TeamLiveRoster({
  team,
  members,
  tasks,
  totalTasks,
  tools,
  starts,
  sessionsById,
  sessionsRead,
  snapshotOf,
  changesByMember,
  readOnly,
  busy,
  selectedMemberId,
  onPreviewMember,
  onOpenTask,
  onViewMemberChanges,
  onFocusSession,
  onStartMember,
  onRecoverMember,
  onStopMember,
  onEditMember,
  onAddMember,
}: Props) {
  const { t } = useTranslation();
  const teamInterrupted = isTeamRestartInterrupted(team);

  const onlineCount = members.filter((member) => {
    const session = member.sessionId && sessionsById ? sessionsById.get(member.sessionId) ?? null : undefined;
    const state = resolveMemberDisplayState({
      member,
      teamInterrupted,
      session,
      sessionsRead,
      snapshot: snapshotOf(member.sessionId),
    });
    return state === 'busy' || state === 'idle' || state === 'waiting_approval';
  }).length;

  return (
    <section className={styles.rosterSection} data-team-roster="" aria-label={t('sessions.teamView_members')}>
      <div className={styles.sectionHeader}>
        <div className={styles.sectionTitleGroup}>
          <h3 className={styles.sectionTitle}>{t('sessions.teamLiveRosterTitle')}</h3>
          <span className={styles.sectionCount}>
            {t('sessions.teamLiveRosterOnline', { online: onlineCount, total: members.length })}
          </span>
        </div>
        {!readOnly && (
          <Button
            size="sm"
            variant="ghost"
            icon={<Icon name="plus" size={13} />}
            data-team-add-member=""
            onClick={onAddMember}
          >
            {t('sessions.teamAddMember')}
          </Button>
        )}
      </div>

      <div className={styles.rosterGrid} data-team-members-panel="">
        {members.map((member) => {
          const starting = starts.busy.has(member.id);
          const launchError = !member.sessionId && !starting && starts.errors[member.id];
          const snapshot = snapshotOf(member.sessionId);
          const session = member.sessionId && sessionsById ? sessionsById.get(member.sessionId) ?? null : undefined;
          const displayState = resolveMemberDisplayState({
            member,
            teamInterrupted,
            session,
            sessionsRead,
            snapshot,
          });
          const tone = starting ? 'live' : displayStateTone(displayState);
          const toolName = tools.find((item) => item.id === member.toolId)?.name ?? member.toolId;
          const currentTask = activeTaskForMember(member.id, tasks);
          const runningTool = member.launchMode === 'acp' ? activeToolSummary(snapshot) : null;
          const reply = member.launchMode === 'acp' && snapshot ? latestReply(snapshot.timeline) : null;
          const command = member.launchMode === 'acp' && snapshot ? latestCommand(snapshot) : null;
          const changeStats = changesByMember[member.id];
          const leadDecomposing = totalTasks === 0 && member.isLead && (displayState === 'busy' || starting);

          const statusLabel = starting
            ? t('sessions.teamMemberStarting')
            : displayState === 'busy' && runningTool
              ? t('sessions.teamMemberRunningTool', { tool: runningTool })
              : displayState === 'unknown'
                ? t(sessionsRead === 'failed' ? 'sessions.teamMemberStateUnknown' : 'sessions.teamMemberStateLoading')
                : displayState === 'interrupted_resumable'
                  ? t('sessions.teamMemberInterruptedResumable')
                  : displayState === 'not_started'
                    ? t('sessions.teamMemberNotStarted')
                    : t(`sessions.teamMemberStatus_${displayState}`);

          const snippet = launchError
            ? null
            : leadDecomposing
              ? (reply ? hideSecrets(reply.text.replace(/\s+/g, ' ')).text : t('sessions.teamLeadDecomposingHint'))
              : runningTool
                ? t('sessions.teamMemberRunningTool', { tool: runningTool })
                : reply
                  ? hideSecrets(reply.text.replace(/\s+/g, ' ')).text
                  : command
                    ? `${hideSecrets(command.text.replace(/\s+/g, ' ')).text} (${t('sessions.acpTerminalExit', { code: command.exitCode })})`
                    : member.launchMode === 'terminal'
                      ? t('sessions.teamTerminalCardSummary')
                      : displayState === 'interrupted_resumable'
                        ? t('sessions.teamMemberInterruptedHint')
                        : member.role || null;

          const isSelected = selectedMemberId === member.id;
          const canRecover = displayState === 'interrupted_resumable' && !!onRecoverMember && !readOnly;

          return (
            <article
              key={member.id}
              className={styles.rosterCard}
              data-team-member-card={member.id}
              data-selected={isSelected || undefined}
              data-tone={tone}
            >
              <header className={styles.rosterCardHead}>
                <div className={styles.rosterIdentity}>
                  <ToolIcon toolId={member.toolId} size={17} />
                  <strong className={styles.rosterName} title={member.name}>{member.name}</strong>
                  {member.isLead && <span className={styles.memberLead}>{t('sessions.teamLeadBadge')}</span>}
                </div>
                <span
                  className={styles.rosterStatus}
                  data-tone={tone}
                  data-team-member-status={starting ? 'starting' : displayState}
                >
                  <span className={styles.dot} data-tone={tone} data-pulse={displayState === 'busy' || starting || undefined} aria-hidden="true" />
                  <span className={styles.rosterStatusText} title={statusLabel}>{statusLabel}</span>
                </span>
              </header>

              <div className={styles.rosterMeta}>
                <span>{toolName}</span>
                <span>·</span>
                <span>{t(member.launchMode === 'acp' ? 'sessions.acpModeChat' : 'sessions.acpModeTerminal')}</span>
                {member.model && (
                  <>
                    <span>·</span>
                    <span className={styles.rosterModel} data-team-member-model-badge="" title={member.model}>{member.model}</span>
                  </>
                )}
              </div>

              {currentTask && (
                <button
                  type="button"
                  className={styles.rosterTaskPill}
                  data-team-member-task={currentTask.id}
                  onClick={() => onOpenTask(currentTask.id)}
                >
                  <span className={styles.dot} data-tone={currentTask.status === 'in_progress' || currentTask.status === 'verifying' ? 'live' : 'wait'} aria-hidden="true" />
                  <span className={styles.rosterTaskTitle} title={currentTask.title}>{currentTask.title}</span>
                </button>
              )}

              {launchError ? (
                <p className={styles.error} role="alert" data-team-launch-error={member.id}>{launchError}</p>
              ) : snippet ? (
                <p className={styles.rosterSnippet} data-team-member-snippet={member.id} title={snippet}>{snippet}</p>
              ) : null}

              <footer className={styles.rosterFooter}>
                <button
                  type="button"
                  className={styles.rosterChangesBtn}
                  data-team-member-changes={member.id}
                  onClick={() => onViewMemberChanges(member.id)}
                >
                  {changeStats?.available && changeStats.changedFiles > 0 ? (
                    <>
                      <span>{t('sessions.teamChangesFilesCount', { count: changeStats.changedFiles })}</span>
                      <span className={styles.diffAdd}>+{changeStats.additions}</span>
                      <span className={styles.diffDel}>-{changeStats.deletions}</span>
                    </>
                  ) : (
                    <span>{member.sharedDirectory ? t('sessions.teamSharedDirectory') : t('sessions.teamOwnWorktree')}</span>
                  )}
                </button>

                <div className={styles.rosterActions}>
                  <Button
                    size="sm"
                    variant="ghost"
                    data-team-preview-member={member.id}
                    onClick={() => onPreviewMember(member.id)}
                  >
                    {t('sessions.teamPreviewMember')}
                  </Button>
                  {canRecover && (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!!busy}
                      loading={busy === 'recover:' + member.id}
                      data-team-recover-member={member.id}
                      onClick={() => onRecoverMember(member.id)}
                    >
                      {t('sessions.teamRecoverMemberAction')}
                    </Button>
                  )}
                  {!member.sessionId && !canRecover && !readOnly && (
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={starting}
                      data-team-launch-member={member.id}
                      onClick={() => onStartMember(member)}
                    >
                      {t(launchError ? 'sessions.teamRetryTask' : 'sessions.teamLaunchMember')}
                    </Button>
                  )}
                  {member.sessionId && (
                    <IconButton
                      size="sm"
                      aria-label={t('sessions.teamFocusSession')}
                      title={t('sessions.teamFocusSession')}
                      icon={<Icon name="maximize" size={13} />}
                      data-team-focus-session={member.id}
                      onClick={() => onFocusSession(member.sessionId!)}
                    />
                  )}
                  <IconButton
                    size="sm"
                    aria-label={t('sessions.teamInspectDiff')}
                    title={t('sessions.teamInspectDiff')}
                    icon={<Icon name="gitCompare" size={13} />}
                    data-team-inspect-diff={member.id}
                    onClick={() => onViewMemberChanges(member.id)}
                  />
                  {!readOnly && (
                    <IconButton
                      size="sm"
                      aria-label={t('sessions.teamEditMember')}
                      title={t('sessions.teamEditMember')}
                      icon={<Icon name="pencil" size={13} />}
                      data-team-edit-member={member.id}
                      onClick={() => onEditMember(member.id)}
                    />
                  )}
                  {member.sessionId && !readOnly && (
                    <IconButton
                      size="sm"
                      disabled={!!busy}
                      aria-label={t('sessions.teamStopMember')}
                      title={t('sessions.teamStopMember')}
                      icon={<Icon name="square" size={12} />}
                      data-team-stop-member={member.id}
                      onClick={() => onStopMember(member)}
                    />
                  )}
                </div>
              </footer>
            </article>
          );
        })}
      </div>
    </section>
  );
});
