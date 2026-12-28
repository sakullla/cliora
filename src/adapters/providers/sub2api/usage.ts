import type { UsageMetric } from '../../../types/usage';
import i18n from '../../../i18n';

const PERIODS: Record<string, string> = { daily: 'metricDaily', weekly: 'metricWeekly', monthly: 'metricMonthly', '5h': 'metricFiveHours', '1d': 'metricDaily', '7d': 'metricWeekly' };

/**
 * The query names a limit "Key 所属套餐 · daily": the only part that differs comes last and is the first to be cut.
 * Here the period leads, and the number of the plan follows where the site names one.
 */
export const sub2apiUsagePresentation = {
  id: 'sub2api',
  metricLabel: (metric: UsageMetric) => {
    const ofPlan = /^sub2api-plan-(?:.+-)?(daily|weekly|monthly)$/.exec(metric.id);
    const period = ofPlan?.[1] ?? (metric.id.startsWith('sub2api-key-window-') ? metric.label.split(' · ').pop()! : '');
    if (!Object.hasOwn(PERIODS, period)) return metric.label;
    const name = i18n.t(`tools.adapters.sub2api.${PERIODS[period]}`);
    return ofPlan && metric.subjectId ? i18n.t('tools.adapters.sub2api.metricOfPlan', { name, plan: metric.subjectId }) : name;
  },
};
