import { IconCheck } from '../Icons';
import { Page, PageHeader } from '../ui';
import styles from './settings.module.css';

type ChoicePageProps<T extends string> = {
  title: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
  onBack: () => void;
  /** An option is `<testId>-<value>`. */
  testId: string;
};

/** One setting with a few values. The page stays open, so the result is visible at once. */
export function ChoicePage<T extends string>({ title, value, options, onChange, onBack, testId }: ChoicePageProps<T>) {
  return (
    <Page header={<PageHeader title={title} onBack={onBack} backTestId="settings-back-btn" />}>
      <div role="radiogroup" aria-label={title}>
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={option.value === value}
            className={styles.choice}
            onClick={() => onChange(option.value)}
            data-testid={`${testId}-${option.value}`}
          >
            <span>{option.label}</span>
            {option.value === value && <IconCheck size={20} />}
          </button>
        ))}
      </div>
    </Page>
  );
}
