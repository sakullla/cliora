import { useTranslation } from 'react-i18next';
import type { TeamLimits, TeamRecord } from '../../types/team';
import { DEFAULT_MAX_AUTO_ROUNDS, DEFAULT_MAX_CONCURRENCY, DEFAULT_MAX_GATE_RETRIES, invalidTeamLimit } from './teamModel';
import styles from './TeamLaunchDialog.module.css';

export type LimitDraft = {
  maxConcurrency: string;
  maxAutoRounds: string;
  maxGateRetries?: string;
  maxTotalWakes: string;
  costBudgetUsd: string;
};

export function limitDraft(team?: TeamRecord): LimitDraft {
  return {
    maxConcurrency: String(team?.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY),
    maxAutoRounds: String(team?.maxAutoRounds ?? DEFAULT_MAX_AUTO_ROUNDS),
    maxGateRetries: team ? undefined : String(DEFAULT_MAX_GATE_RETRIES),
    maxTotalWakes: String(team?.config?.maxTotalWakes ?? ''),
    costBudgetUsd: String(team?.costBudgetUsd ?? ''),
  };
}

export function parseLimits(draft: LimitDraft): TeamLimits {
  return {
    maxConcurrency: Number(draft.maxConcurrency),
    maxAutoRounds: Number(draft.maxAutoRounds),
    maxTotalWakes: draft.maxTotalWakes.trim() ? Number(draft.maxTotalWakes) : null,
    costBudgetUsd: draft.costBudgetUsd.trim() ? Number(draft.costBudgetUsd) : null,
  };
}

export function TeamLimitFields({ value, onChange }: { value: LimitDraft; onChange: (next: LimitDraft) => void }) {
  const { t } = useTranslation();
  const issue = invalidTeamLimit({
    ...parseLimits(value),
    maxGateRetries: value.maxGateRetries === undefined ? undefined : Number(value.maxGateRetries),
  });
  const fields = [
    ['maxConcurrency', 'teamMaxConcurrency', 1, 32],
    ['maxAutoRounds', 'teamMaxAutoRounds', 1, 100],
    ['maxGateRetries', 'teamMaxGateRetries', 0, 20],
    ['maxTotalWakes', 'teamMaxTotalWakes', 1, 4294967295],
    ['costBudgetUsd', 'teamCostBudgetUsd', 0, undefined],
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
              placeholder={key === 'maxTotalWakes' || key === 'costBudgetUsd' ? t('sessions.teamCostBudgetOptional') : undefined}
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
