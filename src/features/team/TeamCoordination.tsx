import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui';
import type { TeamLimits, TeamOverview, TeamMemberRecord, TeamRecord } from '../../types/team';
import { limitDraft, parseLimits } from './limitDraft';
import { TeamLimitFields } from './TeamLimitFields';
import {
  computeCoordinationOverhead, formatPromptBytes, formatReportedUsd, invalidTeamLimit, wakeLimitReached,
} from './teamModel';
import styles from './TeamWorkspace.module.css';

export function TeamLimitsEditor({ team, busy, onCancel, onSave }: {
  team: TeamRecord;
  busy: boolean;
  onCancel: () => void;
  onSave: (limits: TeamLimits) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(() => limitDraft(team));
  const limits = parseLimits(draft);
  const wouldPause = wakeLimitReached({ ...team, ...limits, config: { ...team.config, maxTotalWakes: limits.maxTotalWakes } });
  return (
    <div className={styles.inlineForm} data-team-limits="" inert={busy}>
      <TeamLimitFields value={draft} onChange={setDraft} />
      {wouldPause && <p className={styles.warnBanner}>{t('sessions.teamLimitsExhausted')}</p>}
      <div className={styles.inlineFormActions}>
        <Button size="sm" variant="ghost" onClick={onCancel}>{t('common.dialog.cancel')}</Button>
        <Button size="sm" variant="secondary" data-team-save-limits="" disabled={busy || !!invalidTeamLimit(limits)}
          onClick={() => onSave(limits)}>{t('sessions.teamSaveLimits')}</Button>
      </div>
    </div>
  );
}

type ReportedTokens = Pick<TeamMemberRecord, 'reportedTurns' | 'reportedInputTokens' | 'reportedOutputTokens'>;

function TurnUsage({ report }: { report: ReportedTokens }) {
  const { t } = useTranslation();
  if (!report.reportedTurns) return null;
  return <span data-team-reported="">{t('sessions.teamTurnUsage', {
    turns: report.reportedTurns,
    input: report.reportedInputTokens?.toLocaleString() ?? '—',
    output: report.reportedOutputTokens?.toLocaleString() ?? '—',
  })}</span>;
}

function coordinationStats(members: TeamMemberRecord[]) {
  const report: ReportedTokens = { reportedTurns: 0 };
  let bytes = 0;
  let wakes = 0;
  let deliveries = 0;
  for (const member of members) {
    bytes += member.wakePromptBytes ?? 0;
    wakes += member.mailboxWakes ?? 0;
    deliveries += member.mailboxDeliveries ?? 0;
    report.reportedTurns = (report.reportedTurns ?? 0) + (member.reportedTurns ?? 0);
    if (member.reportedInputTokens != null) report.reportedInputTokens = (report.reportedInputTokens ?? 0) + member.reportedInputTokens;
    if (member.reportedOutputTokens != null) report.reportedOutputTokens = (report.reportedOutputTokens ?? 0) + member.reportedOutputTokens;
  }
  return { bytes, wakes, deliveries, report };
}

export function TeamCoordination({ detail }: { detail: Pick<TeamOverview, 'team' | 'members' | 'metrics'> }) {
  const { t } = useTranslation();
  const overhead = computeCoordinationOverhead(detail);
  const { bytes, wakes, deliveries, report } = coordinationStats(detail.members);
  const cap = detail.team.config?.maxTotalWakes;
  return (
    <div data-team-metrics="">
      <div className={styles.metricsStrip}>
        <div className={styles.metricCell}>
          <span>{t('sessions.teamMetricProgress')}</span>
          <strong>{overhead.completedTasks}/{overhead.totalTasks} ({overhead.progressPct}%)</strong>
        </div>
        <div className={styles.metricCell} data-warn={(cap != null && overhead.autoWakeCount >= cap) || undefined}>
          <span>{t('sessions.teamMetricWakes')}</span>
          <strong data-team-wakes="">{overhead.autoWakeCount}{cap != null ? ' / ' + cap : ''}</strong>
        </div>
        <div className={styles.metricCell}>
          <span>{t('sessions.teamMetricMailbox')}</span>
          <strong>{overhead.mailboxCount}</strong>
        </div>
        <div className={styles.metricCell}>
          <span>{t('sessions.teamMetricRetries')}</span>
          <strong>{overhead.retryCount}</strong>
        </div>
        <div className={styles.metricCell}>
          <span>{t('sessions.teamMetricTokens')}</span>
          <strong data-team-tokens="">{overhead.totalTokens ? overhead.totalTokens.toLocaleString() : '—'}</strong>
        </div>
        <div className={styles.metricCell} data-warn={overhead.budgetExceeded || undefined}>
          <span>{t('sessions.teamMetricCost')}</span>
          <strong data-team-cost="">
            {formatReportedUsd(overhead.estimatedCostUsd)}
            {overhead.costBudgetUsd != null ? ' / ' + formatReportedUsd(overhead.costBudgetUsd) : ''}
          </strong>
        </div>
      </div>
      <div className={styles.overhead}>
        {detail.team.config?.leadOnlyPlanning && <span>{t('sessions.teamLeadOnlyPlanning')}</span>}
        <span>{t('sessions.teamPromptVolume', { bytes: formatPromptBytes(bytes) })}</span>
        <span>{t('sessions.teamBatchStats', { deliveries, wakes })}</span>
        <TurnUsage report={report} />
        <span>{t('sessions.teamReportedOnly')}</span>
      </div>
    </div>
  );
}

export function TeamMemberStats({ member }: { member: TeamMemberRecord }) {
  const { t } = useTranslation();
  return (
    <div className={styles.overhead} data-team-member-metrics="">
      <span>{t('sessions.teamMemberStats', {
        wakes: member.autoWakeCount, tokens: member.tokensUsed ? member.tokensUsed.toLocaleString() : '—',
      })} · {formatReportedUsd(member.estimatedCostUsd)}</span>
      <TurnUsage report={member} />
      <span>{t('sessions.teamMemberMail', { sent: member.messagesSent ?? 0, failures: member.gateFailures ?? 0 })}</span>
      <span>{t('sessions.teamPromptVolume', { bytes: formatPromptBytes(member.wakePromptBytes ?? 0) })}</span>
      <span>{t('sessions.teamBatchStats', { deliveries: member.mailboxDeliveries ?? 0, wakes: member.mailboxWakes ?? 0 })}</span>
    </div>
  );
}
