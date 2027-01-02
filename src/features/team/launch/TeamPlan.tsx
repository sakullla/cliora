import { useTranslation } from 'react-i18next';
import { hasAcpChat, type AdapterDescriptor } from '../../../types/native';
import type { CreateTeamMemberInput } from '../../../types/team';
import { isTeamTool } from '../teamModel';
import styles from '../TeamLaunchDialog.module.css';

/** Concise one-line launch summary plus conditional notices only when action or attention is needed. */
export function TeamPlan({ members, tools, autoLaunch, worktrees, baseRef, prepareCommand }: {
  members: readonly CreateTeamMemberInput[];
  tools: readonly AdapterDescriptor[];
  autoLaunch: boolean;
  /** False when no worktree can be made from the directory. */
  worktrees: boolean;
  baseRef?: string | null;
  prepareCommand?: string | null;
}) {
  const { t, i18n } = useTranslation();
  if (!members.length) return null;
  const list = new Intl.ListFormat(i18n.language, { type: 'conjunction' });
  const names = (some: readonly CreateTeamMemberInput[]) => list.format(some.map((member) => member.name.trim() || t('sessions.teamMemberUnnamed')));
  const own = members.filter((member) => !member.sharedDirectory);
  const launchable = tools.filter(isTeamTool);
  const oneTool = members.length > 1 && new Set(members.map((member) => member.toolId)).size === 1 ? launchable.find((tool) => tool.id === members[0].toolId) : undefined;
  const reason = !oneTool ? '' : launchable.length === 1 ? 'teamPlanOnlyCli' : launchable.filter(hasAcpChat).length === 1 && hasAcpChat(oneTool) ? 'teamPlanOnlyChatCli' : '';
  const summaryParts = [
    t(autoLaunch ? 'sessions.teamPlanSessions' : 'sessions.teamPlanSessionsLater', { count: members.length }),
    own.length > 0 ? t('sessions.teamPlanWorktrees', { count: own.length }) : t('sessions.teamSharedDirectory'),
    own.length > 0 && worktrees && baseRef?.trim() ? `${t('sessions.teamBaseRefLabel')}: ${baseRef.trim()}` : null,
  ].filter(Boolean);

  return <section className={styles.plan} aria-label={t('sessions.teamPlanHeading')} data-team-plan="">
    <p className={styles.planSummary} data-team-plan-sessions={members.length}>{summaryParts.join(' · ')}</p>
    {own.length > 0 && worktrees && prepareCommand?.trim() && (
      <p className={styles.planNote} data-team-plan-prepare="">
        {t('sessions.launcherInlinePrepare')}: <code>{prepareCommand.trim()}</code>
      </p>
    )}
    {oneTool && reason && <p className={styles.planNote}>{t(`sessions.${reason}`, { tool: oneTool.name })}</p>}
    {!worktrees && <p className={own.length ? styles.warn : styles.planNote} role={own.length ? 'alert' : undefined} data-team-plan-no-worktree="">
      {t(own.length ? 'sessions.teamPlanWorktreeFails' : 'sessions.teamPlanNoWorktree', { names: names(own) })}
    </p>}
    {members.some((member) => member.launchMode === 'terminal') && <p className={styles.planNote}>{t('sessions.teamTerminalHint')}</p>}
    {members.some((member) => member.permissionProfile === 'auto_yolo') && <p role="alert" className={styles.error}>{t('sessions.teamYoloWarning')}</p>}
  </section>;
}
