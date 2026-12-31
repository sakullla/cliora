import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { useQuotaFeed } from '../tools/useQuotaFeed';
import type { AdapterDescriptor } from '../../types/native';
import { quotaReadingStale, quotaPreview, usageLevel, usagePercent, usageResetShort } from '../tools/usageDisplay';
import styles from './WorkbenchQuotaHint.module.css';

export type WorkbenchQuotaHintProps = {
  /** Active session's tool id (if any); falls back to most urgent quota alert across tools. */
  activeToolId?: string | null;
  tools: AdapterDescriptor[];
  active: boolean;
  onOpenTool?: (toolId: string) => void;
  onOpenUsage?: () => void;
};

/**
 * Lightweight, non-intrusive quota indicator for the workbench auxiliary area (R8).
 * Reads cached quota once when active and updates passively on `cliora:usage-updated`
 * and `cliora:quota-alert` (zero idle polling). Never fabricates 0% for missing or failed readings.
 */
export function WorkbenchQuotaHint({ activeToolId, tools, active, onOpenTool, onOpenUsage }: WorkbenchQuotaHintProps) {
  const { t } = useTranslation();
  const { queries, cache, alerts } = useQuotaFeed(active);
  const indicator = useMemo(() => {
    const enabled = queries.filter((item) => item.config.enabled);
    if (!enabled.length && !alerts.length) return null;

    const now = Date.now();
    const cacheByKey = new Map(cache.map((item) => [`${item.queryId}:${item.generation}`, item]));
    const toolName = (id: string) => tools.find((item) => item.id === id)?.name ?? id;

    // 1) Prioritize urgent alert for active tool, then any urgent alert.
    const activeAlert = alerts.find((item) => activeToolId && item.toolId === activeToolId) ?? alerts[0] ?? null;
    if (activeAlert) {
      const tone: 'danger' | 'warning' = activeAlert.severity === 'critical' ? 'danger' : 'warning';
      const isBudgetAlert = activeAlert.kind === 'daily_budget' || activeAlert.kind === 'monthly_budget';
      return {
        target: isBudgetAlert ? 'usage' as const : 'tool' as const,
        toolId: isBudgetAlert ? null : (activeAlert.toolId ?? activeToolId ?? tools[0]?.id ?? null),
        tone,
        label: activeAlert.title,
        detail: activeAlert.detail,
      };
    }

    // 2) Otherwise show the active session tool's cached quota summary (only if real data or explicit error exists).
    const match = enabled.find((item) =>
      activeToolId && item.config.program.kind === 'official' && item.config.program.tool === activeToolId,
    ) ?? enabled[0];
    if (!match) return null;

    const toolId = match.config.program.kind === 'official' ? match.config.program.tool : null;
    const entry = cacheByKey.get(`${match.id}:${match.generation}`);
    const title = match.config.label.trim() || (toolId ? toolName(toolId) : match.config.site || match.id);

    if (entry?.authPaused) {
      return {
        target: 'tool' as const,
        toolId: toolId ?? activeToolId ?? tools[0]?.id ?? null,
        tone: 'danger' as const,
        label: t('sessions.quotaHintAuthError', { name: title }),
        detail: entry.errors[0]?.message ?? t('tools.quotaOverview.authError'),
      };
    }

    if (entry && (entry.errors?.length || entry.success?.result.errors?.length || quotaReadingStale(match, entry, now))) {
      return {
        target: 'tool' as const,
        toolId: toolId ?? activeToolId ?? tools[0]?.id ?? null,
        tone: 'warning' as const,
        label: t(entry.success ? 'sessions.quotaHintStale' : 'sessions.quotaHintFailed', { name: title }),
        detail: entry.errors?.[0]?.message ?? t('tools.quotaOverview.stale'),
      };
    }

    const metrics = entry?.success?.result.metrics ?? [];
    const preview = quotaPreview(metrics, now);
    const primary = preview.primary[0];
    if (!primary) return null;

    const pctUsed = usagePercent(primary);
    if (pctUsed === null) return null;
    const remainingPct = Math.max(0, Math.min(100, Math.round(100 - pctUsed)));
    const level = usageLevel(primary, now);
    const resetShort = usageResetShort(primary, now);
    const tone: 'danger' | 'warning' | 'ok' =
      level === 'expired' || level === 'over' || level === 'spent' || remainingPct <= 10
        ? 'danger'
        : level === 'near' || remainingPct <= 25
          ? 'warning'
          : 'ok';

    return {
      target: 'tool' as const,
      toolId: toolId ?? activeToolId ?? tools[0]?.id ?? null,
      tone,
      label: t('sessions.quotaHintRemaining', { name: title, pct: remainingPct }),
      detail: [primary.label, resetShort ? t('tools.quotaOverview.resetsIn', { text: resetShort }) : '']
        .filter(Boolean)
        .join(' · '),
    };
  }, [queries, cache, alerts, activeToolId, tools, t]);

  if (!active || !indicator) return null;

  const canOpenUsage = indicator.target === 'usage' && Boolean(onOpenUsage);
  const canOpenTool = indicator.target === 'tool' && Boolean(indicator.toolId && onOpenTool);
  const fallbackOpenUsage = indicator.target === 'tool' && !indicator.toolId && Boolean(onOpenUsage);
  const clickable = canOpenUsage || canOpenTool || fallbackOpenUsage;
  const handleClick = () => {
    if (canOpenUsage || fallbackOpenUsage) {
      onOpenUsage?.();
    } else if (indicator.toolId) {
      onOpenTool?.(indicator.toolId);
    }
  };
  const content = (
    <>
      <span className={styles.dot} data-tone={indicator.tone} aria-hidden="true" />
      <span className={styles.text}>{indicator.label}</span>
      {clickable && <Icon name="chevronRight" size={11} className={styles.arrow} />}
    </>
  );

  if (clickable) {
    return (
      <button
        type="button"
        className={styles.hint}
        data-workbench-quota-hint=""
        data-tone={indicator.tone}
        title={[indicator.label, indicator.detail].filter(Boolean).join('\n')}
        onClick={handleClick}
      >
        {content}
      </button>
    );
  }

  return (
    <span
      className={styles.hint}
      data-workbench-quota-hint=""
      data-tone={indicator.tone}
      title={[indicator.label, indicator.detail].filter(Boolean).join('\n')}
    >
      {content}
    </span>
  );
}
