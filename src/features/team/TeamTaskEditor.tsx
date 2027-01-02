import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui';
import { agentTeam } from '../../lib/native';
import type { TaskReference, TeamOverview, TeamTaskRecord } from '../../types/team';
import { editTask, taskInput, type EditableTask } from './taskDraft';
import { taskIssue } from './teamModel';
import { TeamTaskFields } from './TeamTaskFields';
import { TeamTaskPicker } from './TeamTaskPicker';
import styles from './TeamWorkspace.module.css';

export type TaskEditorState = {
  original: TeamTaskRecord | null;
  draft: EditableTask;
  selected: TaskReference[];
};

// Keep the version and dependency labels captured at the start of the edit.
// A refreshed page does not necessarily contain these tasks.
export function startTaskEdit(
  original: TeamTaskRecord | null,
  references: readonly TaskReference[] = [],
  initialDependencies: readonly TaskReference[] = [],
): TaskEditorState {
  const base = editTask('', original ?? undefined);
  if (original) {
    return {
      original,
      draft: base,
      selected: (original.dependsOn ?? []).map(
        (id) => references.find((task) => task.id === id) ?? { id, title: id, status: 'pending' },
      ),
    };
  }
  const uniqueDeps = initialDependencies.filter(
    (dep, index, arr) => arr.findIndex((item) => item.id === dep.id) === index,
  );
  return {
    original: null,
    draft: { ...base, dependsOn: uniqueDeps.map((dep) => dep.id) },
    selected: [...uniqueDeps],
  };
}

type Props = {
  detail: Pick<TeamOverview, 'team' | 'members' | 'metrics'>;
  editor: TaskEditorState;
  onChange: (state: TaskEditorState) => void;
  busy: boolean;
  /** This draft is being saved, maybe since before the page was left and opened again. */
  saving: boolean;
  onCancel: () => void;
  onSave: (save: () => Promise<void>) => void;
};

export function TeamTaskEditor({ detail, editor, onChange, busy, saving, onCancel, onSave }: Props) {
  const { t } = useTranslation();
  const { draft, selected, original } = editor;
  const title = useRef<HTMLInputElement>(null);
  useEffect(() => {
    title.current?.focus({ preventScroll: true });
  }, []);
  const setDraft = (next: EditableTask) => onChange({ ...editor, draft: next });
  const input = taskInput(draft);
  const issue = taskIssue(input, detail.members);
  async function save() {
    if (original) {
      await agentTeam.updateTask(detail.team.id, original.id, { ...input, expectedUpdatedAt: original.updatedAt });
    } else {
      await agentTeam.createTasks(detail.team.id, [input]);
    }
  }
  return (
    <div className={styles.inlineForm} data-team-inline-task-form="" inert={busy}>
      <input
        ref={title}
        type="text" value={draft.title} aria-label={t('sessions.teamTaskTitlePlaceholder')}
        placeholder={t('sessions.teamTaskTitlePlaceholder')}
        onChange={(event) => setDraft({ ...draft, title: event.currentTarget.value })}
      />
      <TeamTaskFields task={draft} members={detail.members} onChange={(patch) => setDraft({ ...draft, ...patch })} />
      {detail.metrics.totalTasks > (original ? 1 : 0) && (
        <TeamTaskPicker
          teamId={detail.team.id} label={t('sessions.teamTaskDependsOn')}
          selected={selected} exclude={original?.id} multiple
          onChange={(tasks) => onChange({
            ...editor, selected: tasks, draft: { ...draft, dependsOn: tasks.map((item) => item.id) },
          })}
        />
      )}
      <div className={styles.inlineFormActions}>
        <Button size="sm" variant="ghost" onClick={onCancel}>{t('common.dialog.cancel')}</Button>
        <Button
          size="sm" variant="secondary" disabled={!!issue || busy} loading={saving}
          data-team-submit-task="" data-dialog-save="" onClick={() => onSave(save)}
        >
          {original ? t('sessions.teamSaveTask') : t('sessions.teamAddTaskConfirm')}
        </Button>
      </div>
    </div>
  );
}
