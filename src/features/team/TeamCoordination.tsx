import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, Segmented } from '../../components/ui';
import type { OrchestrationMode, TeamLimitsUpdate, TeamMemberRecord, TeamOverview, TeamRecord } from '../../types/team';
import { limitDraft, parseLimits } from './limitDraft';
import { TeamLimitFields, type ExtendedLimitDraft } from './TeamLimitFields';
import {
  computeCoordinationOverhead, formatPromptBytes, formatReportedUsd, invalidTeamLimit,
  ORCHESTRATION_MODES, teamOrchestrationMode, wakeLimitReached,
} from './teamModel';
import styles from './TeamWorkspace.module.css';

function formatElapsed(createdAt: number, updatedAt: number, isTerminal: boolean): string {
  const end = isTerminal && updatedAt > createdAt ? updatedAt : Date.now();
  const secs = Math.max(0, Math.round((end - createdAt) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ${secs % 60}s`;
  const hours = Math.floor(mins / 60);
  return `${hours}h ${mins % 60}m`;
}

export function TeamLimitsEditor({ team, busy, onCancel, onSave }: {
  team: TeamRecord;
  busy: boolean;
  onCancel: () => void;
  onSave: (limits: TeamLimitsUpdate) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<ExtendedLimitDraft>(() => ({
    ...limitDraft(team),
    stalledTaskMinutes: team.config?.stalledTaskMinutes != null ? String(team.config.stalledTaskMinutes) : '',
  }));
  const [orchestrationMode, setOrchestrationMode] = useState<OrchestrationMode>(() => teamOrchestrationMode(team));

  const stalledTaskMinutes = draft.stalledTaskMinutes?.trim() ? Number(draft.stalledTaskMinutes) : null;
  const limits: TeamLimitsUpdate = {
    ...parseLimits(draft),
    stalledTaskMinutes,
    orchestrationMode,
  };
  const wouldPause = wakeLimitReached({ ...team, ...limits, config: { ...team.config, maxTotalWakes: limits.maxTotalWakes } });
  const invalid = invalidTeamLimit(limits);

  return (
    <div className={styles.inlineForm} data-team-limits="" inert={busy}>
      <div className={styles.modeField}>
        <span className={styles.fieldLabel}>{t('sessions.teamOrchestrationModeLabel')}</span>
        <Segmented<OrchestrationMode>
          size="sm"
          label={t('sessions.teamOrchestrationModeLabel')}
          value={orchestrationMode}
          onChange={setOrchestrationMode}
          options={ORCHESTRATION_MODES.map((mode) => ({
            value: mode,
            label: t(`sessions.teamMode_${mode}`),
          }))}
        />
        <p className={styles.quiet}>{t(`sessions.teamModeHint_${orchestrationMode}`)}</p>
      </div>
      <TeamLimitFields value={draft} onChange={setDraft} />
      {wouldPause && <p className={styles.warnBanner}>{t('sessions.teamLimitsExhausted')}</p>}
      <div className={styles.inlineFormActions}>
        <Button size="sm" variant="ghost" onClick={onCancel}>{t('common.dialog.cancel')}</Button>
        <Button size="sm" variant="secondary" data-team-save-limits="" disabled={busy || !!invalid}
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
  let hasTerminal = false;
  for (const member of members) {
    if (member.launchMode === 'terminal') hasTerminal = true;
    bytes += member.wakePromptBytes ?? 0;
    wakes += member.mailboxWakes ?? 0;
    deliveries += member.mailboxDeliveries ?? 0;
    report.reportedTurns = (report.reportedTurns ?? 0) + (member.reportedTurns ?? 0);
    if (member.reportedInputTokens != null) report.reportedInputTokens = (report.reportedInputTokens ?? 0) + member.reportedInputTokens;
    if (member.reportedOutputTokens != null) report.reportedOutputTokens = (report.reportedOutputTokens ?? 0) + member.reportedOutputTokens;
  }
  return { bytes, wakes, deliveries, report, hasTerminal };
}

export function TeamCoordination({ detail }: { detail: Pick<TeamOverview, 'team' | 'members' | 'metrics'> }) {
  const { t } = useTranslation();
  const overhead = computeCoordinationOverhead(detail);
  const { bytes, wakes, deliveries, report, hasTerminal } = coordinationStats(detail.members);
  const cap = detail.team.config?.maxTotalWakes;
  const terminal = detail.team.status === 'completed' || detail.team.status === 'failed' || detail.team.status === 'disbanded';
  const elapsed = formatElapsed(detail.team.createdAt, detail.team.updatedAt, terminal);

  return (
    <div className={styles.usageWrap} data-team-metrics="">
      <div className={styles.metricsStrip}>
        <div className={styles.metricCell}>
          <span>{t('sessions.teamMetricProgress')}</span>
          <strong>{overhead.completedTasks}/{overhead.totalTasks} ({overhead.progressPct}%)</strong>
        </div>
        <div className={styles.metricCell}>
          <span>{t('sessions.teamMetricElapsed')}</span>
          <strong>{elapsed}</strong>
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
        <div className={styles.metricCell} data-warn={(cap != null && overhead.autoWakeCount >= cap) || undefined}>
          <span>{t('sessions.teamMetricWakes')}</span>
          <strong data-team-wakes="">{overhead.autoWakeCount}{cap != null ? ' / ' + cap : ''}</strong>
        </div>
        <div className={styles.metricCell}>
          <span>{t('sessions.teamMetricMailbox')}</span>
          <strong>{overhead.mailboxCount}</strong>
        </div>
      </div>

      {detail.members.length > 0 && (
        <div className={styles.usageMembers} data-team-usage-members="">
          <h4 className={styles.subHeading}>{t('sessions.teamUsageByMember')}</h4>
          <ul className={styles.usageMemberList}>
            {detail.members.map((member) => {
              const isTerminal = member.launchMode === 'terminal';
              return (
                <li key={member.id} className={styles.usageMemberRow}>
                  <span className={styles.usageMemberName}>
                    <ToolIcon toolId={member.toolId} size={14} />
                    <strong>{member.name}</strong>
                  </span>
                  {isTerminal ? (
                    <span className={styles.quiet} data-team-terminal-no-tokens="">
                      {t('sessions.teamTerminalNoTokenStats')}
                    </span>
                  ) : (
                    <span className={styles.usageMemberNums}>
                      {member.tokensUsed ? member.tokensUsed.toLocaleString() : '—'}
                      {' · '}
                      {formatReportedUsd(member.estimatedCostUsd)}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {hasTerminal && <p className={styles.quiet}>{t('sessions.teamTerminalNoTokenNote')}</p>}

      <details className={styles.context} data-team-usage-details="">
        <summary>{t('sessions.teamUsageDetails')}</summary>
        <div className={styles.overhead}>
          <span>{t('sessions.teamMetricRetries')}: {overhead.retryCount}</span>
          {detail.team.config?.leadOnlyPlanning && <span>{t('sessions.teamLeadOnlyPlanning')}</span>}
          <span>{t('sessions.teamPromptVolume', { bytes: formatPromptBytes(bytes) })}</span>
          <span>{t('sessions.teamBatchStats', { deliveries, wakes })}</span>
          <TurnUsage report={report} />
          <span>{t('sessions.teamReportedOnly')}</span>
        </div>
      </details>
    </div>
  );
}

export function TeamMemberStats({ member }: { member: TeamMemberRecord }) {
  const { t } = useTranslation();
  if (member.launchMode === 'terminal') {
    return (
      <div className={styles.overhead} data-team-member-metrics="">
        <span data-team-terminal-no-tokens="">{t('sessions.teamTerminalNoTokenStats')}</span>
        <span>{t('sessions.teamMemberMail', { sent: member.messagesSent ?? 0, failures: member.gateFailures ?? 0 })}</span>
      </div>
    );
  }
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
