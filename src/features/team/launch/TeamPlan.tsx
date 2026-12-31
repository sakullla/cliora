import { useTranslation } from 'react-i18next';
import type { AdapterDescriptor } from '../../../types/native';
import type { CreateTeamMemberInput } from '../../../types/team';
import { isTeamTool } from '../teamModel';
import { leavesFilesAlone } from './launchDraft';
import styles from '../TeamLaunchDialog.module.css';

/** What starting means: how many sessions, where each member works and what it may do without asking. */
export function TeamPlan({ members, tools, autoLaunch, worktrees }: {
  members: readonly CreateTeamMemberInput[];
  tools: readonly AdapterDescriptor[];
  autoLaunch: boolean;
  /** False when no worktree can be made from the directory. */
  worktrees: boolean;
}) {
  const { t, i18n } = useTranslation();
  if (!members.length) return null;
  const list = new Intl.ListFormat(i18n.language, { type: 'conjunction' });
  const names = (some: readonly CreateTeamMemberInput[]) => list.format(some.map((member) => member.name.trim() || t('sessions.teamMemberUnnamed')));
  const own = members.filter((member) => !member.sharedDirectory);
  const shared = members.filter((member) => member.sharedDirectory);
  const careful = members.filter(leavesFilesAlone);
  const profiles = [...new Set(members.map((member) => member.permissionProfile ?? 'manual'))];
  const launchable = tools.filter(isTeamTool);
  const oneTool = members.length > 1 && new Set(members.map((member) => member.toolId)).size === 1 ? launchable.find((tool) => tool.id === members[0].toolId) : undefined;
  const reason = !oneTool ? '' : launchable.length === 1 ? 'teamPlanOnlyCli' : launchable.filter((tool) => tool.acp?.state === 'supported').length === 1 && oneTool.acp?.state === 'supported' ? 'teamPlanOnlyChatCli' : '';
  return <section className={styles.plan} aria-label={t('sessions.teamPlanHeading')} data-team-plan="">
    <p data-team-plan-sessions={members.length}>{t(autoLaunch ? 'sessions.teamPlanSessions' : 'sessions.teamPlanSessionsLater', { count: members.length })}{oneTool && reason && ` ${t(`sessions.${reason}`, { tool: oneTool.name })}`}</p>
    <ul>
      {own.length > 0 && <li data-team-plan-worktree="">{t('sessions.teamPlanWorktree', { names: names(own) })}</li>}
      {shared.length > 0 && <li data-team-plan-shared="">{t('sessions.teamPlanShared', { names: names(shared) })}</li>}
      {profiles.map((profile) => <li key={profile} data-team-plan-permission={profile}>{t('sessions.teamPlanPermission', {
        profile: t(`sessions.acpPermissionProfile_${profile}`, { defaultValue: profile }), names: names(members.filter((member) => (member.permissionProfile ?? 'manual') === profile)),
      })}</li>)}
      {careful.length > 0 && <li data-team-plan-duty="">{t('sessions.teamPlanDuty', { names: names(careful) })}</li>}
    </ul>
    {!worktrees && <p className={own.length ? styles.warn : undefined} role={own.length ? 'alert' : undefined} data-team-plan-no-worktree="">{t(own.length ? 'sessions.teamPlanWorktreeFails' : 'sessions.teamPlanNoWorktree', { names: names(own) })}</p>}
    {members.some((member) => member.launchMode === 'terminal') && <p>{t('sessions.teamTerminalHint')}</p>}
    {members.some((member) => member.permissionProfile === 'auto_yolo') && <p role="alert" className={styles.error}>{t('sessions.teamYoloWarning')}</p>}
  </section>;
}
