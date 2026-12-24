import { useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect, type FilterSelectDataAttributes, type FilterSelectOption } from '../../components/FilterSelect';
import { Icon } from '../../components/Icon';
import styles from './GitRefSelect.module.css';

export type GitRefOption = {
  value: string;
  /** A short mark on the right of the row: the repository default, a taken branch name. */
  note?: string;
  detail?: string;
  /** A ref that may be read but not chosen, e.g. a branch name a new worktree cannot take. */
  disabled?: boolean;
};

/**
 * The one Git ref dropdown. Every base and branch picker of the launcher uses it, so a ref reads,
 * searches and types the same in the inline card, the advanced dialog and the compare panel.
 * `creatable` adds the free-text row for a ref no option lists (a tag, a commit, a new branch
 * name); a value that is not an option still shows on the closed trigger.
 */
export function GitRefSelect({ kind, label, value, options, placeholder, disabled = false, creatable = false, compact = false, className, triggerData, onChange }: {
  kind: 'base' | 'branch';
  label: string;
  value: string;
  options: GitRefOption[];
  placeholder?: string;
  disabled?: boolean;
  creatable?: boolean;
  /** The 28px row of the inline launcher card instead of the dialog control height. */
  compact?: boolean;
  className?: string;
  triggerData?: FilterSelectDataAttributes;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  const rows = useMemo<FilterSelectOption[]>(() => options.map((option) => ({
    value: option.value,
    label: option.value,
    detail: option.detail,
    note: option.note,
    disabled: option.disabled,
    icon: <Icon name="branch" size={13} />,
  })), [options]);
  const createLabel = useMemo(() => (ref: string) => t('sessions.worktreeRefCreate', { ref }), [t]);
  const rootClass = [styles.root, compact ? styles.compact : '', className ?? ''].filter(Boolean).join(' ');
  const createIcon: ReactNode = <Icon name="plus" size={13} />;
  return (
    <FilterSelect
      className={rootClass}
      panelClassName={styles.panel}
      label={label}
      value={value}
      options={rows}
      placeholder={placeholder}
      disabled={disabled}
      searchable
      creatable={creatable}
      createLabel={createLabel}
      createIcon={createIcon}
      searchLabel={label}
      triggerDetail={false}
      triggerData={{ 'data-git-ref': kind, ...triggerData }}
      onChange={onChange}
    />
  );
}
