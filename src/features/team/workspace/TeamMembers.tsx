import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import { Button, IconButton } from '../../../components/ui';
import type { AdapterDescriptor } from '../../../types/native';
import type { TeamMemberRecord, TeamRecord } from '../../../types/team';
import { TeamMemberStats } from '../TeamCoordination';
import { TeamTerminalHelp } from '../TeamTerminalHelp';
import type { StateTone } from './TeamTaskList';
import styles from '../TeamWorkspace.module.css';

/** Which members start right now, and why the last start of the others failed. */
export type TeamStarts = { busy: ReadonlySet<string>; errors: Readonly<Record<string, string>> };

function memberTone(member: TeamMemberRecord): StateTone {
  if (!member.sessionId) return 'quiet';
  if (member.status === 'busy') return 'live';
  if (member.status === 'waiting_approval' || member.status === 'paused') return 'wait';
  return member.status === 'failed' ? 'bad' : 'quiet';
}

export function TeamMembers({ team, members, tools, starts, readOnly, busy, onStart, onStop, onFocusSession, onInspectDiff, onReview }: {
  team: TeamRecord;
  members: readonly TeamMemberRecord[];
  tools: readonly AdapterDescriptor[];
  starts: TeamStarts;
  readOnly: boolean;
  busy: string;
  onStart: (member: TeamMemberRecord) => void;
  onStop: (member: TeamMemberRecord) => void;
  onFocusSession: (sessionId: string) => void;
  onInspectDiff: (sessionId: string) => void;
  onReview: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  return <ul className={styles.members} data-team-members-panel="">
    {members.map((member) => {
      const { sessionId } = member;
      const starting = starts.busy.has(member.id);
      const error = !sessionId && !starting && starts.errors[member.id];
      const facts = [
        tools.find((tool) => tool.id === member.toolId)?.name ?? member.toolId,
        t(member.launchMode === 'acp' ? 'sessions.acpModeChat' : 'sessions.acpModeTerminal'),
        t(`sessions.acpPermissionProfile_${member.permissionProfile}`, { defaultValue: member.permissionProfile }),
      ];
      const place = member.worktreePath ?? (member.sharedDirectory ? t('sessions.teamSharedDirectory') : team.workspaceDir);
      return <li key={member.id} data-team-member-card={member.id}>
        <div className={styles.memberHead}>
          <ToolIcon toolId={member.toolId} size={18} />
          <strong title={member.name}>{member.name}</strong>
          {member.isLead && <span className={styles.memberLead}>{t('sessions.teamLeadBadge')}</span>}
          <span className={styles.taskState} data-tone={memberTone(member)} data-team-member-status={sessionId ? member.status : 'not_started'}>
            {t(starting ? 'sessions.teamMemberStarting' : sessionId ? `sessions.teamMemberStatus_${member.status}` : 'sessions.teamMemberNotStarted')}
          </span>
        </div>
        <p className={styles.quiet}>{facts.join(' · ')}{member.model && <> · <span data-team-member-model-badge="">{member.model}</span></>}</p>
        {error && <p className={styles.error} role="alert" data-team-launch-error={member.id}>{error}</p>}
        {/* One line before and after the start: a second one would move the members below under the pointer. */}
        {(sessionId || !readOnly) && <div className={styles.actions}>
          {!sessionId && <Button size="sm" loading={starting} data-team-launch-member={member.id} onClick={() => onStart(member)}>{t(error ? 'sessions.teamRetryTask' : 'sessions.teamLaunchMember')}</Button>}
          {sessionId && <Button size="sm" data-team-focus-session={member.id} onClick={() => onFocusSession(sessionId)}>{t('sessions.teamFocusSession')}</Button>}
          {sessionId && member.launchMode === 'acp' && <IconButton size="sm" aria-label={t('sessions.teamInspectDiff')} icon={<Icon name="gitCompare" size={13} />} data-team-inspect-diff={member.id} onClick={() => onInspectDiff(sessionId)} />}
          {sessionId && <IconButton size="sm" aria-label={t('sessions.teamReviewTwiglane')} icon={<Icon name="arrowUpRight" size={13} />} data-team-review-twiglane={member.id} onClick={() => onReview(sessionId)} />}
          {sessionId && !readOnly && <Button size="sm" variant="ghost" disabled={!!busy} loading={busy === 'stop:' + member.id} data-team-stop-member={member.id} onClick={() => onStop(member)}>{t('sessions.teamStopMember')}</Button>}
        </div>}
        <details className={styles.context}>
          <summary>{t('sessions.teamMemberMore')}</summary>
          {member.role && <p>{member.role}</p>}
          <p>{place}</p>
          <TeamMemberStats member={member} />
        </details>
        {member.launchMode === 'terminal' && !readOnly && <TeamTerminalHelp />}
      </li>;
    })}
  </ul>;
}
