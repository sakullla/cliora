import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui';
import { agentTeam } from '../../lib/native';
import type { TaskReference, TeamTaskChoices } from '../../types/team';
import styles from './TeamMissionControl.module.css';

type Props = {
  teamId: string;
  label: string;
  selected: TaskReference[];
  exclude?: string;
  multiple?: boolean;
  onChange: (next: TaskReference[]) => void;
};

/** Search only when opened. Keep explicit selections across pages and searches. */
export function TeamTaskPicker({ teamId, label, selected, exclude, multiple, onChange }: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [choices, setChoices] = useState<TeamTaskChoices>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open) return;
    let disposed = false;
    setChoices(undefined);
    setFailed(false);
    const timer = window.setTimeout(() => {
      void agentTeam.taskChoices(teamId, search.trim(), page).then((response) => {
        if (!disposed) setChoices(response);
      }, () => { if (!disposed) setFailed(true); });
    }, search ? 160 : 0);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [open, teamId, page, search]);
  const available = choices?.tasks.filter((task) =>
    task.id !== exclude && !selected.some((item) => item.id === task.id)
  );
  return (
    <div className={styles.picker} data-team-task-picker="">
      <div className={styles.depList}>
        <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>{label}</Button>
        {selected.map((item) => (
          <button
            type="button" key={item.id} className={styles.depChip} data-active=""
            aria-label={t('sessions.teamRemoveSelection', { title: item.title })}
            onClick={() => onChange(selected.filter((task) => task.id !== item.id))}
          >
            {item.title} ×
          </button>
        ))}
      </div>
      {open && (
        <div className={styles.pickerContent}>
          <div className={styles.filterBar}>
            <input
              type="search" value={search} className={styles.search}
              aria-label={t('sessions.teamPickerSearch')} placeholder={t('sessions.teamPickerSearch')}
              onChange={(event) => { setSearch(event.currentTarget.value); setPage(0); }}
            />
            <Button size="sm" disabled={!page} onClick={() => setPage(page - 1)}>{t('sessions.teamPrevious')}</Button>
            <Button size="sm" disabled={!choices?.hasMore} onClick={() => setPage(page + 1)}>{t('sessions.teamNext')}</Button>
          </div>
          <div className={styles.pickerChoices} aria-busy={!choices && !failed}>
            {failed ? <span role="alert">{t('sessions.teamLoadFailed')}</span>
              : !available ? t('sessions.loading')
                : !available.length ? t('sessions.teamNoTasks') : available.map((item) => (
                  <button
                    type="button" key={item.id} title={item.id}
                    onClick={() => {
                      onChange(multiple ? [...selected, item] : [item]);
                      if (!multiple) setOpen(false);
                    }}
                  >
                    <span>{item.title}</span><span>{t(`sessions.teamTaskStatus_${item.status}`)}</span>
                  </button>
                ))}
          </div>
        </div>
      )}
    </div>
  );
}
