import type { TeamLimits, TeamRecord } from '../../types/team';
import { DEFAULT_MAX_AUTO_ROUNDS, DEFAULT_MAX_CONCURRENCY, DEFAULT_MAX_GATE_RETRIES } from './teamModel.ts';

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
