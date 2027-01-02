import { useTranslation } from 'react-i18next';
import { parseLimits, type LimitDraft } from './limitDraft';
import { invalidTeamLimit } from './teamModel';
import styles from './TeamLaunchDialog.module.css';

export type ExtendedLimitDraft = LimitDraft & {
  stalledTaskMinutes?: string;
};

export function TeamLimitFields<T extends ExtendedLimitDraft>({
  value,
  onChange,
}: {
  value: T;
  onChange: (next: T) => void;
}) {
  const { t } = useTranslation();
  const parsedStalled = value.stalledTaskMinutes?.trim() ? Number(value.stalledTaskMinutes) : null;
  const issue = invalidTeamLimit({
    ...parseLimits(value),
    maxGateRetries: value.maxGateRetries === undefined ? undefined : Number(value.maxGateRetries),
    ...(value.stalledTaskMinutes !== undefined ? { stalledTaskMinutes: parsedStalled } : {}),
  });
  const fields = [
    ['maxConcurrency', 'teamMaxConcurrency', 1, 32],
    ['maxAutoRounds', 'teamMaxAutoRounds', 1, 100],
    ['maxGateRetries', 'teamMaxGateRetries', 0, 20],
    ['maxTotalWakes', 'teamMaxTotalWakes', 1, 4294967295],
    ['costBudgetUsd', 'teamCostBudgetUsd', 0, undefined],
    ['stalledTaskMinutes', 'teamStalledTaskMinutes', 1, 1440],
  ] as const;
  return (
    <>
      <div className={styles.guardrailGrid}>
        {fields.map(([key, label, min, max]) => value[key] !== undefined && (
          <label key={key} className={styles.field}>
            <span>{t(`sessions.${label}`)}</span>
            <input
              type="number" min={min} max={max} step={key === 'costBudgetUsd' ? 'any' : 1}
              value={value[key]} data-team-limit={key}
              aria-invalid={issue === key}
              placeholder={key === 'maxTotalWakes' || key === 'costBudgetUsd' || key === 'stalledTaskMinutes'
                ? t('sessions.teamCostBudgetOptional') : undefined}
              onChange={(event) => onChange({ ...value, [key]: event.currentTarget.value })}
            />
          </label>
        ))}
      </div>
      {issue && <p className={styles.error} role="alert">{t(`sessions.teamInvalidLimit_${issue}`)}</p>}
      <p className={styles.mutedHint}>{t('sessions.teamLimitExplanation')}</p>
    </>
  );
}
