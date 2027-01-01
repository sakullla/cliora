import { useTranslation } from 'react-i18next';
import type { AdapterDescriptor } from '../../../types/native';
import type { CreateTeamMemberInput } from '../../../types/team';
import { isTeamTool } from '../teamModel';
import styles from '../TeamLaunchDialog.module.css';

/** Concise one-line launch summary plus conditional notices only when action or attention is needed. */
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
  const launchable = tools.filter(isTeamTool);
  const oneTool = members.length > 1 && new Set(members.map((member) => member.toolId)).size === 1 ? launchable.find((tool) => tool.id === members[0].toolId) : undefined;
  const reason = !oneTool ? '' : launchable.length === 1 ? 'teamPlanOnlyCli' : launchable.filter((tool) => tool.acp?.state === 'supported').length === 1 && oneTool.acp?.state === 'supported' ? 'teamPlanOnlyChatCli' : '';
  const summaryParts = [
    t(autoLaunch ? 'sessions.teamPlanSessions' : 'sessions.teamPlanSessionsLater', { count: members.length }),
    own.length > 0 ? t('sessions.teamPlanWorktrees', { count: own.length }) : t('sessions.teamSharedDirectory'),
  ];

  return <section className={styles.plan} aria-label={t('sessions.teamPlanHeading')} data-team-plan="">
    <p className={styles.planSummary} data-team-plan-sessions={members.length}>{summaryParts.join(' · ')}</p>
    {oneTool && reason && <p className={styles.planNote}>{t(`sessions.${reason}`, { tool: oneTool.name })}</p>}
    {!worktrees && <p className={own.length ? styles.warn : styles.planNote} role={own.length ? 'alert' : undefined} data-team-plan-no-worktree="">
      {t(own.length ? 'sessions.teamPlanWorktreeFails' : 'sessions.teamPlanNoWorktree', { names: names(own) })}
    </p>}
    {members.some((member) => member.launchMode === 'terminal') && <p className={styles.planNote}>{t('sessions.teamTerminalHint')}</p>}
    {members.some((member) => member.permissionProfile === 'auto_yolo') && <p role="alert" className={styles.error}>{t('sessions.teamYoloWarning')}</p>}
  </section>;
}
