import { useState, type ReactNode } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { BottomSheet } from '../BottomSheet';
import { IconCheck, IconChevronDown, IconMoreHorizontal } from '../Icons';
import { ListGroup, ListRow } from './List';
import { IconButton } from './Page';
import styles from './Choices.module.css';

export type MenuAction = {
  id: string;
  label: string;
  note?: ReactNode;
  icon?: ReactNode;
  end?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
};

export type MenuGroup = { title?: string; actions: MenuAction[] };

type MoreMenuProps = {
  /** Empty groups are left out, so callers can filter actions freely. */
  groups: MenuGroup[];
  /** The heading of the sheet and the name of the button. */
  label?: string;
  /** The button; the sheet is `<testId>-sheet` and an action `<testId>-<id>`. */
  testId?: string;
};

/** The one place for secondary actions of a page: a button that opens a sheet of rows. */
export function MoreMenu({ groups, label, testId }: MoreMenuProps) {
  const { t } = useMobileI18n();
  const [open, setOpen] = useState(false);
  const name = label ?? t('common.more');
  return (
    <>
      <IconButton label={name} onClick={() => setOpen(true)} testId={testId}>
        <IconMoreHorizontal size={22} />
      </IconButton>
      <BottomSheet open={open} onClose={() => setOpen(false)} title={name} testId={testId && `${testId}-sheet`}>
        {groups.filter((group) => group.actions.length > 0).map((group, index) => (
          <ListGroup key={group.title ?? index} title={group.title}>
            {group.actions.map((action) => (
              <ListRow
                key={action.id}
                title={action.label}
                note={action.note}
                wrapNote
                icon={action.icon}
                end={action.end}
                danger={action.danger}
                disabled={action.disabled}
                onClick={() => {
                  setOpen(false);
                  action.onSelect();
                }}
                testId={testId && `${testId}-${action.id}`}
              />
            ))}
          </ListGroup>
        ))}
      </BottomSheet>
    </>
  );
}

export type SelectOption<T extends string> = {
  value: T;
  label: string;
  note?: string;
  disabled?: boolean;
};

type SelectProps<T extends string> = {
  /** Names the choice for screen readers and is the heading of the sheet. */
  label: string;
  value: T;
  options: readonly SelectOption<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  /** The button; an option is `<testId>-<value>`. */
  testId?: string;
};

/** A drop-down: the current value as a button, the options in a sheet. */
export function Select<T extends string>({ label, value, options, onChange, disabled, testId }: SelectProps<T>) {
  const [open, setOpen] = useState(false);
  const current = options.find((option) => option.value === value);
  return (
    <>
      <button
        type="button"
        className={styles.select}
        aria-haspopup="dialog"
        aria-label={`${label}: ${current?.label ?? value}`}
        disabled={disabled}
        onClick={() => setOpen(true)}
        data-testid={testId}
      >
        <span className={styles.value}>{current?.label ?? value}</span>
        <IconChevronDown size={16} />
      </button>
      <BottomSheet open={open} onClose={() => setOpen(false)} title={label} testId={testId && `${testId}-sheet`}>
        <div role="radiogroup" aria-label={label}>
          {options.map((option) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={option.value === value}
              disabled={option.disabled}
              className={styles.option}
              onClick={() => {
                setOpen(false);
                if (option.value !== value) onChange(option.value);
              }}
              data-testid={testId && `${testId}-${option.value}`}
            >
              <span className={styles.optionText}>
                <span>{option.label}</span>
                {option.note && <span className={styles.optionNote}>{option.note}</span>}
              </span>
              {option.value === value && <IconCheck size={20} />}
            </button>
          ))}
        </div>
      </BottomSheet>
    </>
  );
}
