import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../../components/FilterSelect';
import { Segmented } from '../../components/ui';
import type { CreateTeamMemberInput } from '../../types/team';
import { chooseReviewer, taskInput, type EditableTask } from './taskDraft';
import { taskIssue } from './teamModel';
import styles from './TeamLaunchDialog.module.css';

type Props = {
  task: EditableTask;
  members: readonly CreateTeamMemberInput[];
  onChange: (patch: Partial<EditableTask>) => void;
  index?: number;
};

export function TeamTaskFields({ task, members, onChange, index = 0 }: Props) {
  const { t } = useTranslation();
  const options = members.filter((m) => m.id).map((m) => ({
    value: m.id!, label: m.name.trim() || m.role || m.toolId,
  }));
  const issue = taskIssue(taskInput(task), members);
  return (
    <>
      <div className={styles.grid}>
        <label className={styles.field}>
          <span>{t('sessions.teamTaskGoal')}</span>
          <textarea
            className={styles.textarea} rows={2} data-team-task-goal={index}
            value={task.goal}
            placeholder={t('sessions.teamTaskGoalPlaceholder')}
            onChange={(event) => onChange({ goal: event.currentTarget.value })}
          />
        </label>
        <label className={styles.field}>
          <span>{t('sessions.teamAcceptance')}</span>
          <textarea
            className={styles.textarea} rows={2} data-team-task-acceptance={index}
            value={task.acceptanceRaw}
            placeholder={t('sessions.teamAcceptanceHint')}
            onChange={(event) => onChange({ acceptanceRaw: event.currentTarget.value })}
          />
        </label>
      </div>
      <div className={styles.gateRow}>
        <textarea
          className={styles.paths} rows={1}
          aria-label={t(task.onePathPerLine ? 'sessions.teamTaskOnePathPerLine' : 'sessions.teamTaskOwnedPathsPlaceholder')}
          value={task.ownedPathsRaw}
          placeholder={t(task.onePathPerLine ? 'sessions.teamTaskOnePathPerLine' : 'sessions.teamTaskOwnedPathsPlaceholder')}
          onChange={(event) => onChange({ ownedPathsRaw: event.currentTarget.value })}
        />
        <FilterSelect className={styles.select}
          label={t('sessions.teamAssignMember')}
          value={task.assignedMemberId}
          options={[{ value: '', label: t('sessions.teamUnassigned') }, ...options]}
          onChange={(assignedMemberId) => onChange({
            assignedMemberId,
            gateReviewerMemberId: chooseReviewer(members, assignedMemberId, task.gateReviewerMemberId),
          })}
        />
      </div>
      <div className={styles.gateRow}>
        <Segmented<EditableTask['gateKind']>
          size="sm"
          label={t('sessions.teamTaskGateKind')}
          value={task.gateKind}
          onChange={(gateKind) => onChange({
            gateKind,
            gateReviewerMemberId: chooseReviewer(members, task.assignedMemberId, task.gateReviewerMemberId),
          })}
          options={[
            { value: 'none', label: t('sessions.teamTaskGateNone') },
            { value: 'command', label: t('sessions.teamTaskGateCommand') },
            { value: 'reviewer', label: t('sessions.teamTaskGateReviewer') },
          ]}
        />
        {task.gateKind === 'command' && (
          <input
            type="text"
            data-team-task-gate-cmd={index}
            value={task.gateCommand}
            aria-label={t('sessions.teamTaskGateCommand')}
            placeholder={t('sessions.teamTaskGateCmdPlaceholder')}
            onChange={(event) => onChange({ gateCommand: event.currentTarget.value })}
          />
        )}
        {task.gateKind === 'reviewer' && (
          <>
            <FilterSelect className={styles.select}
              label={t('sessions.teamTaskGateReviewerSelect')}
              value={task.gateReviewerMemberId}
              options={options.filter((option) => option.value !== task.assignedMemberId)}
              onChange={(gateReviewerMemberId) => onChange({ gateReviewerMemberId })}
            />
            <input
              type="text"
              data-team-task-gate-instructions={index}
              value={task.gateReviewerInstructions}
              aria-label={t('sessions.teamTaskGateReviewerInstructionsPlaceholder')}
              placeholder={t('sessions.teamTaskGateReviewerInstructionsPlaceholder')}
              onChange={(event) => onChange({ gateReviewerInstructions: event.currentTarget.value })}
            />
          </>
        )}
      </div>
      {task.onePathPerLine && <p className={styles.mutedHint}>{t('sessions.teamTaskOnePathPerLine')}</p>}
      {task.gateKind === 'command' && <p className={styles.mutedHint}>{t('sessions.teamGateCommandHint')}</p>}
      {issue && issue !== 'missing_task_title' && (
        <p className={styles.error} role="alert" data-team-task-error={issue}>
          {t(`sessions.teamIssue_${issue}`)}
        </p>
      )}
    </>
  );
}
