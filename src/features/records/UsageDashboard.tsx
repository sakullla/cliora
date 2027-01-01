import { NativeUsageSummary } from './NativeUsageSummary';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { save } from '@tauri-apps/plugin-dialog';
import { acp, native, nativeAvailable } from '../../lib/native';
import type { AdapterDescriptor } from '../../types/native';
import type { Project } from '../../types/launch';
import type { HistoryFilter, HistoryPrice, UsageBucket, UsageGroup, UsageReport, UsageTotals } from '../../types/history';
import { FilterSelect } from '../../components/FilterSelect';
import { RowMenu } from '../../components/RowMenu';
import { SearchField } from '../../components/SearchField';
import { HistoryPriceDialog, type PriceTarget } from './HistoryPriceDialog';
import { ToolIcon, toolOptions } from '../../components/ToolIcon';
import { Icon } from '../../components/Icon';
import {
  nativeUnitLabel, knownTokens, formatTotalTokens, usageSummary, usageDetail, DAY_MS, clockTime, exactMoney, formatMoney,
  formatPercent, formatTokens, periodValue, ratio, shortDate, tokenParts, type TokenPart, type UsageMetric,
} from './usageFormat';
import { buildUsageCsvExport, buildUsageJsonExport, suggestedUsageExportFilename } from './usageExport';
import { UsageTrend } from './UsageTrend';
import { searchShortcutHint } from '../../lib/shortcut';
import { Button, FilterChip, Segmented, StatePanel } from '../../components/ui';
import { DateRangeFilter, type RangeKey } from './DateRangeFilter';
import { QuotaNotice } from '../tools/QuotaNotice';
import { useQuotaPlace } from '../tools/useQuotaAlerts';
import { useQuotaFeed } from '../tools/useQuotaFeed';
import i18n from '../../i18n';
import styles from './UsageDashboard.module.css';

type UsageRange = RangeKey;
type Period = { range: UsageRange; from: string; to: string };
const rangeIds: UsageRange[] = ['today', 'yesterday', '7', '30', 'month', 'all', 'custom'];
const rangePresetKey = (id: UsageRange) => id === '7' ? 'week' : id === '30' ? 'month30' : id;
const ranges = (): Array<{ id: UsageRange; label: string }> => rangeIds.map((id) => ({ id, label: i18n.t(`records.page.preset.${rangePresetKey(id)}`) }));
const rangeStorageKey = 'cliora.usage.range';
const storedRange = (): UsageRange => {
  try {
    const value = localStorage.getItem(rangeStorageKey);
    return rangeIds.some((id) => id === value) && value !== 'custom' ? value as UsageRange : 'today';
  } catch { return 'today'; }
};
const dateLocale = () => (i18n.language || '').toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN';

const isoDay = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const parseDay = (iso: string) => { const [year, month, day] = iso.split('-').map(Number); return new Date(year, (month || 1) - 1, day || 1); };
const shiftDay = (iso: string, days: number) => { const date = parseDay(iso); return isoDay(new Date(date.getFullYear(), date.getMonth(), date.getDate() + days)); };
const startOf = (iso: string) => parseDay(iso).getTime();
const endOf = (iso: string) => startOf(shiftDay(iso, 1));

function bounds(range: UsageRange, today: string, customFrom: string, customTo: string): { fromMs: number | null; toMs: number | null } {
  switch (range) {
    case 'today': return { fromMs: startOf(today), toMs: endOf(today) };
    case 'yesterday': return { fromMs: startOf(shiftDay(today, -1)), toMs: startOf(today) };
    case '7': return { fromMs: startOf(shiftDay(today, -6)), toMs: endOf(today) };
    case '30': return { fromMs: startOf(shiftDay(today, -29)), toMs: endOf(today) };
    case 'month': return { fromMs: startOf(`${today.slice(0, 8)}01`), toMs: endOf(today) };
    case 'custom': {
      const [from, to] = customFrom && customTo && customFrom > customTo ? [customTo, customFrom] : [customFrom, customTo];
      return { fromMs: from ? startOf(from) : null, toMs: to ? endOf(to) : null };
    }
    default: return { fromMs: null, toMs: null };
  }
}

function comparisonLabel(range: UsageRange, previous: { from: number; to: number }) {
  if (range === 'today') return i18n.t('records.usage.compareYesterday');
  const days = Math.max(1, Math.round((previous.to - previous.from) / DAY_MS));
  return days === 1 ? i18n.t('records.usage.comparePrevDay') : i18n.t('records.usage.comparePrevDays', { days });
}

function rangeCaption(report: UsageReport | null, range: UsageRange, now: number) {
  if (!report?.from || !report.to) return range === 'all' ? i18n.t('records.usage.allIndexed') : '';
  const day = (ms: number) => new Date(ms).toLocaleDateString(dateLocale(), { month: 'long', day: 'numeric' });
  const end = Math.min(report.to, now);
  if (report.to > now && report.from <= now) {
    return new Date(report.from).toDateString() === new Date(now).toDateString()
      ? i18n.t('records.usage.todayRange', { time: clockTime(now) })
      : i18n.t('records.usage.rangeToToday', { from: day(report.from), time: clockTime(now) });
  }
  const last = end - 1;
  return new Date(report.from).toDateString() === new Date(last).toDateString() ? i18n.t('records.usage.fullDay', { date: day(report.from) }) : i18n.t('records.usage.rangeSpan', { from: day(report.from), to: day(last) });
}

function Delta({ current, previous, label, title }: { current: number | null; previous: number | null | undefined; label: string; title: string }) {
  if (current === null || previous === null || previous === undefined) return null;
  if (previous === 0) {
    return <span className={styles.delta} data-direction={current > 0 ? 'up' : 'flat'} title={title}>{current > 0 ? i18n.t('records.usage.deltaNew') : i18n.t('records.usage.deltaFlat')}<small>{label}</small></span>;
  }
  const change = (current - previous) / previous;
  const direction = Math.abs(change) < 0.005 ? 'flat' : change > 0 ? 'up' : 'down';
  const arrow = direction === 'up' ? '↑' : direction === 'down' ? '↓' : '→';
  return <span className={styles.delta} data-direction={direction} title={title}>{arrow} {formatPercent(Math.abs(change))}<small>{label}</small></span>;
}

function Composition({ totals }: { totals: UsageTotals }) {
  let offset = 0;
  return <div className={styles.composition} role="group" aria-label={i18n.t('records.usage.compositionAria')}>
    <div className={styles.donut} aria-hidden="true">
      <svg viewBox="0 0 160 160">
        <circle cx="80" cy="80" r="62" className={styles.donutTrack} />
        {tokenParts().map((part) => {
          const share = ratio(totals[part.key], totals.total) * 100;
          const start = offset; offset += share;
          return share > 0 && <circle key={part.key} cx="80" cy="80" r="62" pathLength="100" data-part={part.key}
            strokeDasharray={`${Math.max(share - 0.7, 0.1)} ${100 - Math.max(share - 0.7, 0.1)}`} strokeDashoffset={-start} />;
        })}
      </svg>
      <div><strong>{formatTokens(totals.total)}</strong><small>{i18n.t('records.usage.totalTokens')}</small></div>
    </div>
    <ul>
      {tokenParts().map((part) => <li key={part.key} title={`${part.hint}：${totals[part.key].toLocaleString()} token`}>
        <i data-key={part.key} aria-hidden="true" /><span>{part.label}</span><strong>{formatTokens(totals[part.key])}</strong><small>{formatPercent(ratio(totals[part.key], totals.total))}</small>
      </li>)}
    </ul>
  </div>;
}

/** Only readings the source supplies become chart controls. */
function SummaryMetric({ selected, title, onSelect, children }: {
  selected: boolean; title: string; onSelect?: () => void; children: ReactNode;
}) {
  if (!onSelect) return <div className={styles.metric}>{children}</div>;
  return <button type="button" className={styles.metric} data-interactive="" data-focus={selected || undefined}
    aria-pressed={selected} title={title} onClick={onSelect}>{children}</button>;
}

type BreakdownView = 'model' | 'tool' | 'project';
function Breakdown({ report, toolName, filter, onFilter, onPrice, view, onView }: {
  report: UsageReport; toolName: (id: string) => string;
  filter: { toolId: string; model: string; projectId: string };
  onFilter: (next: Partial<{ toolId: string; model: string; projectId: string }>) => void;
  onPrice: (toolId: string, model: string) => void;
  view: BreakdownView; onView: (view: BreakdownView) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const rows = view === 'model' ? report.byModel : view === 'tool' ? report.byTool : report.byProject;
  const visible = expanded ? rows : rows.slice(0, 8);
  const total = report.totals.total;
  const isActive = (row: UsageGroup) => view === 'model' ? !!row.model && filter.model === row.model : view === 'tool' ? filter.toolId === row.toolId : !!row.projectId && filter.projectId === row.projectId;
  const toggle = (row: UsageGroup) => {
    if (view === 'model' && row.model) onFilter({ model: isActive(row) ? '' : row.model });
    else if (view === 'tool' && row.toolId) onFilter({ toolId: isActive(row) ? '' : row.toolId });
    else if (view === 'project' && row.projectId) onFilter({ projectId: isActive(row) ? '' : row.projectId });
  };
  const subtitle = (row: UsageGroup) => view === 'model' ? t('records.usage.subtitleModel', { tool: toolName(row.toolId ?? ''), count: row.totals.requests.toLocaleString(), unknown: row.totals.unknownRequestRecords ? t('records.usage.subtitleUnknown') : '' }) : t('records.usage.subtitle', { sessions: row.totals.sessions, count: row.totals.requests.toLocaleString(), unknown: row.totals.unknownRequestRecords ? t('records.usage.subtitleUnknown') : '' });
  return <section className={styles.card} aria-labelledby="usage-breakdown-title">
    <header className={styles.cardHead}>
      <div className={styles.cardTitle}><h3 id="usage-breakdown-title">{t('records.usage.breakdownTitle')}</h3></div>
      <Segmented size="sm" label={t('records.usage.breakdownAria')} value={view} onChange={(item) => { onView(item); setExpanded(false); }}
        options={(['model', 'tool', 'project'] as const).map((item) => ({ value: item, label: t(`records.usage.dim.${item}`) }))} />
    </header>
    <ol className={styles.rank} aria-label={view === 'model' ? t('records.usage.byModel') : view === 'tool' ? t('records.usage.byTool') : t('records.usage.byProject')}>
      {visible.map((row) => {
        const share = ratio(row.totals.total, total);
        const clickable = view === 'model' ? !!row.model : view === 'tool' ? !!row.toolId : !!row.projectId;
        const content = <>
          <span className={styles.rankIcon}>{view === 'project' ? <Icon name="folder" size={16} /> : <ToolIcon toolId={row.toolId ?? ''} size={20} />}</span>
          <span className={styles.rankName}><strong title={row.label}>{view === 'tool' ? toolName(row.label) : row.label}</strong><small title={subtitle(row)}>{subtitle(row)}</small></span>
          <span className={styles.rankBar} aria-hidden="true"><i style={{ width: `${Math.max(share * 100, row.totals.total > 0 ? 1 : 0)}%` }} /></span>
          <span className={styles.rankValue} title={usageDetail(row.totals)}><strong>{usageSummary(row.totals)}</strong><small>{knownTokens(row.totals) ? formatPercent(share) : t('records.native.noTokensShort')}</small></span>
          <span className={styles.rankCost} data-unpriced={row.totals.cost === null || undefined} title={exactMoney(row.totals.cost, report.currency)}>{formatMoney(row.totals.cost, report.currency)}</span>
        </>;
        return <li key={row.key} data-active={isActive(row) || undefined}>
          {clickable ? <button type="button" className={styles.rankMain} aria-pressed={isActive(row)} title={isActive(row) ? t('records.usage.untoggleTitle') : t('records.usage.toggleTitle')} onClick={() => toggle(row)}>{content}</button> : <div className={styles.rankMain}>{content}</div>}
          {view === 'model' && row.toolId && knownTokens(row.totals) && <button type="button" className={styles.priceButton} data-unpriced={!row.priced || undefined} onClick={() => onPrice(row.toolId ?? '', row.model ?? '')} title={row.priced ? t('records.usage.priceTitleAdjust', { label: row.label }) : t('records.usage.priceTitleFill', { label: row.label })}>{row.priced ? t('records.usage.priceEdit') : t('records.usage.priceSet')}</button>}
        </li>;
      })}
    </ol>
    {rows.length > 8 && <button type="button" className={styles.more} onClick={() => setExpanded((value) => !value)}>{expanded ? t('records.usage.collapse') : t('records.usage.showAll', { count: rows.length })}</button>}
  </section>;
}

export type UsageNotify = { status: (text: string, protect?: boolean) => void; alert: (value: unknown) => void; readAlert: (value: unknown) => void; clear: () => void };

export function UsageDashboard({ actions, search, onSearchChange, favoriteOnly, onClearSearch, onClearFavoriteOnly, active, tools, projects, prices, onPricesChange, scanVersion, scanning, lastScanAt, onOpenSession, onOpenQuota, notify }: {
  /** Where the page header takes this view's own actions. */
  actions: HTMLElement | null;
  search: string; onSearchChange: (value: string) => void; favoriteOnly: boolean; onClearSearch: () => void; onClearFavoriteOnly: () => void; active: boolean; tools: AdapterDescriptor[]; projects: Project[]; prices: HistoryPrice[]; onPricesChange: (prices: HistoryPrice[]) => void;
  scanVersion: number; scanning: boolean; lastScanAt: number | null; onOpenSession: (id: string) => void; onOpenQuota?: () => void; notify: UsageNotify;
}) {
  const { t } = useTranslation();
  const quota = useQuotaFeed(active);
  useQuotaPlace(active);
  const [range, setRange] = useState<UsageRange>(storedRange);
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [toolId, setToolId] = useState('');
  const [model, setModel] = useState('');
  const [projectId, setProjectId] = useState('');
  const [metric, setMetric] = useState<UsageMetric>('tokens');
  const [tokenPart, setTokenPart] = useState<TokenPart | null>(null);
  const [periods, setPeriods] = useState<Period[]>([]);
  const parentPeriod = periods.at(-1);
  const header = useRef<HTMLDivElement>(null);
  const focusPeriod = useRef(false);
  useEffect(() => {
    if (!active || !focusPeriod.current) return;
    focusPeriod.current = false;
    const target = header.current?.querySelector<HTMLButtonElement>('[data-period-back]') ??
      header.current?.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]');
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest' });
  }, [active, periods]);
  const [breakdownView, setBreakdownView] = useState<BreakdownView>('model');
  const [report, setReport] = useState<UsageReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [readError, setReadError] = useState(false);
  const [staleRead, setStaleRead] = useState(false);
  const [retry, setRetry] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [priceTarget, setPriceTarget] = useState<PriceTarget | null>(null);
  const [exporting, setExporting] = useState<'' | 'csv' | 'json'>('');
  const [boundaryExpanded, setBoundaryExpanded] = useState(false);
  const request = useRef(0);
  const loaded = useRef(false);
  // Filter key and value of the last report that was read successfully.
  const shownFilter = useRef('');
  const lastGood = useRef<UsageReport | null>(null);
  const completedReport = useRef<{ key: string; at: number } | null>(null);

  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [active]);
  useEffect(() => { try { if (range !== 'custom') localStorage.setItem(rangeStorageKey, range); } catch { /* storage is optional */ } }, [range]);

  const today = isoDay(new Date(now));
  const { fromMs, toMs } = useMemo(() => bounds(range, today, customFrom, customTo), [range, today, customFrom, customTo]);
  const toolKey = tools.map((item) => item.id).join('|');
  const filter = useMemo<HistoryFilter>(() => ({
    toolId: toolId || null, model: model || null, projectId: projectId || null, search: search.trim() || null,
    fromMs, toMs, favoriteOnly, tools: toolKey ? toolKey.split('|') : null,
  }), [toolId, model, projectId, fromMs, toMs, toolKey, search, favoriteOnly]);

  useEffect(() => {
    if (!active || !nativeAvailable) return;
    const queryKey = JSON.stringify([filter, scanVersion, retry]);
    const completed = completedReport.current;
    if (completed?.key === queryKey && Date.now() - completed.at < 60_000) return;
    completedReport.current = null;
    const sequence = ++request.current;
    const filterKey = JSON.stringify(filter);
    setLoading(true); setReadError(false); setStaleRead(false);
    if (filterKey !== shownFilter.current) setReport(null);
    // A failed read falls back to the last successful report instead of an empty usage
    // view. The screen then says the figures are the previous read and offers a reload;
    // only a failure with no earlier report at all clears the dashboard.
    const fallback = lastGood.current;
    const timer = window.setTimeout(() => {
      native.getUsageReport(filter)
        .then((value) => { if (sequence === request.current) { setReport(value); lastGood.current = value; shownFilter.current = filterKey; loaded.current = true; completedReport.current = { key: queryKey, at: Date.now() }; } })
        .catch(() => {
          if (sequence !== request.current) return;
          // Only a retry of the same filter may keep the earlier figures. A changed
          // filter must not borrow the previous range's numbers or empty conclusion.
          const unchanged = filterKey === shownFilter.current;
          setReport(unchanged ? fallback : null);
          setReadError(true);
          setStaleRead(unchanged && !!fallback);
        })
        .finally(() => { if (sequence === request.current) setLoading(false); });
    }, loaded.current ? 120 : 0);
    return () => { window.clearTimeout(timer); request.current++; };
  }, [filter, active, scanVersion, retry]);

  // Keep the report and filter state, and release the hidden chart and table nodes.
  if (!active) return null;

  const toolName = (id: string) => tools.find((item) => item.id === id)?.name ?? id;
  const totals = report?.totals ?? null;
  const previous = report?.previous ?? null;
  const compare = previous ? comparisonLabel(range, previous) : '';
  const compareTitle = previous ? t('records.usage.compareTitle', { from: new Date(previous.from).toLocaleString(dateLocale()), to: new Date(previous.to).toLocaleString(dateLocale()) }) : '';
  const empty = !!report && report.totals.usageRecords === 0;
  const pricedShare = totals ? ratio(totals.total - totals.unpricedTokens, totals.total) : 0;
  const cache = totals ? periodValue(totals, 'cacheRate') : null;
  const requests = totals ? periodValue(totals, 'requests') : null;
  const metrics: { value: UsageMetric; label: string }[] = [];
  if (totals) {
    if (knownTokens(totals)) metrics.push({ value: 'tokens', label: 'Token' });
    else {
      // CLI-reported units take the place of tokens when the scope has no token data.
      for (const unit of new Set((totals.nativeUsage ?? []).map(item => item.unit))) {
        metrics.push({ value: `native:${unit}`, label: nativeUnitLabel(unit) });
      }
    }
    if (totals.cost !== null) metrics.push({ value: 'cost', label: t('records.usage.cost') });
    if (requests !== null) metrics.push({ value: 'requests', label: t('records.usage.callsShort') });
    if (cache !== null) metrics.push({ value: 'cacheRate', label: t('records.usage.rateShort') });
  }
  const shownMetric = metrics.find(option => option.value === metric)?.value ?? metrics[0]?.value ?? 'tokens';
  function selectMetric(value: UsageMetric) {
    setMetric(value);
    if (value === 'tokens') setTokenPart(null);
  }
  function metricAction(value: UsageMetric) {
    return metrics.length > 1 && metrics.some(option => option.value === value) ? () => selectMetric(value) : undefined;
  }
  // Unknown, partial and unpriced figures stay visible as one quiet expandable inline strip
  // instead of being folded into the totals or silently zeroed.
  const boundaryItems: Array<{ key: string; label: string; tone?: 'warning'; title?: string; onClick?: () => void }> = [];
  if (report && totals) {
    if (totals.unpricedTokens > 0) boundaryItems.push({ key: 'unpriced', label: t('records.usage.boundaryUnpriced', { percent: formatPercent(1 - pricedShare) }), tone: 'warning', onClick: () => openPrice() });
    if ((totals.unknownTokenRecords ?? 0) > 0 && empty) boundaryItems.push({ key: 'unknownTokens', label: t('records.usage.boundaryUnknownTokens', { count: totals.unknownTokenRecords }) });
    if (totals.unknownRequestRecords > 0) boundaryItems.push({ key: 'unknownCalls', label: t('records.usage.boundaryUnknownCalls', { count: totals.unknownRequestRecords }) });
    if (report.partialSessions > 0) boundaryItems.push({ key: 'partial', label: t('records.usage.boundaryPartial', { count: report.partialSessions }), tone: 'warning', title: `${t('records.usage.notePartial', { count: report.partialSessions })}${t('records.usage.notePartialSuffix')}` });
    if (report.staleSessions > 0) boundaryItems.push({ key: 'stale', label: t('records.usage.boundaryStale', { count: report.staleSessions }), tone: 'warning', title: `${t('records.usage.noteStale', { count: report.staleSessions })}${t('records.usage.notePartialSuffix')}` });
    if (report.untimedRequests > 0) boundaryItems.push({ key: 'untimed', label: t('records.usage.boundaryUntimed', { count: report.untimedRequests }), title: t('records.usage.noteUntimed', { count: report.untimedRequests.toLocaleString() }) });
    if (report.duplicateRequests > 0) boundaryItems.push({ key: 'merged', label: t('records.usage.boundaryMerged', { count: report.duplicateRequests }), title: t('records.usage.noteMerged', { count: report.duplicateRequests.toLocaleString() }) });
    if (report.mixedCurrency) boundaryItems.push({ key: 'mixed', label: t('records.usage.noteMixed', { currency: report.currency }), tone: 'warning' });
  }
  const showBoundary = boundaryItems.length > 0;
  const visibleBoundary = boundaryExpanded ? boundaryItems : boundaryItems.slice(0, 1);
  const hiddenBoundaryCount = Math.max(0, boundaryItems.length - visibleBoundary.length);
  function choosePeriod(next: UsageRange) {
    setPeriods([]);
    setRange(next);
  }
  function inspectPeriod(bucket: UsageBucket) {
    if (!report || loading || report.bucket === 'hour') return;
    const from = Math.max(bucket.start, report.from ?? bucket.start);
    const to = Math.min(bucket.end, report.to ?? bucket.end);
    if (from >= to) return;
    focusPeriod.current = true;
    setPeriods(items => [...items, { range, from: customFrom, to: customTo }]);
    setCustomFrom(isoDay(new Date(from)));
    setCustomTo(isoDay(new Date(to - 1)));
    setRange('custom');
  }
  function restorePeriod() {
    if (!parentPeriod) return;
    focusPeriod.current = true;
    setCustomFrom(parentPeriod.from);
    setCustomTo(parentPeriod.to);
    setRange(parentPeriod.range);
    setPeriods(items => items.slice(0, -1));
  }
  const parentLabel = parentPeriod && (parentPeriod.range === 'custom'
    ? [parentPeriod.from, parentPeriod.to].join(' – ')
    : ranges().find(preset => preset.id === parentPeriod.range)?.label);

  function openPrice(tool = toolId, name = model) {
    setPriceTarget({ toolId: tool, model: name === '__unknown__' ? '' : name });
  }

  function savedPrice(price: HistoryPrice) {
    onPricesChange([...prices.filter(item => item.toolId !== price.toolId || item.model !== price.model), price]);
    completedReport.current = null;
    setPriceTarget(null);
    notify.status(t('records.usage.priceSaved'), true);
    // Re-read through the same request sequence and stale-data handling as a manual refresh.
    setRetry(value => value + 1);
  }

  const scanned = lastScanAt ?? (report?.scans.length ? Math.max(...report.scans.map((item) => item.scannedAt)) : null);
  const updatedAt = scanned ? t('records.usage.updatedAt', { time: clockTime(scanned) }) : null;
  const modelOptions = [{ value: '', label: t('records.page.allModels') }, ...(report?.models ?? []).map((item) => ({ value: item, label: item })), ...(model && !(report?.models ?? []).includes(model) ? [{ value: model, label: model }] : [])];
  const scopeLabel = rangeCaption(report, range, now);
  const filterNote = search.trim() || favoriteOnly ? t('records.usage.filtered', { parts: [search.trim() ? t('records.usage.filterSearch', { query: search.trim() }) : '', favoriteOnly ? t('records.page.favoriteOnly') : ''].filter(Boolean).join(' · ') }) : '';
  const headMeta = [scopeLabel, filterNote].filter(Boolean).join(' · ') || t('records.usage.overviewSubtitle');

  async function exportUsageReport(format: 'csv' | 'json') {
    if (!report || exporting) return;
    setExporting(format);
    try {
      const locale = (i18n.language || '').toLowerCase().startsWith('en') ? 'en' : 'zh';
      const toolNames = Object.fromEntries(tools.map((item) => [item.id, item.name]));
      const projectNames = Object.fromEntries(projects.map((item) => [item.id, item.name]));
      const context = {
        locale: locale as 'zh' | 'en',
        filters: {
          range,
          rangeLabel: scopeLabel || range,
          toolId: toolId || null,
          model: model || null,
          projectId: projectId || null,
          search: search.trim() || null,
          favoriteOnly,
        },
        toolNames,
        projectNames,
      };
      const content = format === 'csv'
        ? buildUsageCsvExport(report, context)
        : buildUsageJsonExport(report, context);
      const defaultPath = suggestedUsageExportFilename(format, now);
      if (nativeAvailable) {
        const destination = await save({
          title: t(format === 'csv' ? 'records.usage.exportCsvTitle' : 'records.usage.exportJsonTitle'),
          defaultPath,
          filters: [{ name: format === 'csv' ? 'CSV' : 'JSON', extensions: [format] }],
        });
        if (!destination) return;
        notify.clear();
        await acp.exportMarkdown(destination, content);
        notify.status(t('records.usage.exported', { path: destination }), true);
      } else {
        const blob = new Blob([content], { type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        try {
          const link = document.createElement('a');
          link.href = url;
          link.download = defaultPath;
          link.click();
        } finally {
          URL.revokeObjectURL(url);
        }
        notify.status(t('records.usage.exported', { path: defaultPath }), true);
      }
    } catch (value) {
      notify.alert(value);
    } finally {
      setExporting('');
    }
  }

  return <div className={styles.dashboard} data-loading={loading || undefined} aria-busy={loading || undefined}>
    <h2 className="sr-only">{t('records.usage.title')}</h2>
    {actions && createPortal(<>
        <span className={styles.overviewMeta} title={headMeta}>{headMeta}</span>
        <span className={styles.freshness} title={!scanning && !loading && updatedAt || undefined}>
          {scanning || loading ? <><span className="spinner" aria-hidden="true" />{scanning ? t('records.page.syncing') : t('records.usage.updating')}</> : scanned
            ? <><span className={styles.fullTime}>{updatedAt}</span><time className={styles.shortTime} aria-label={updatedAt ?? undefined}>{clockTime(scanned)}</time></>
            : t('records.usage.notScanned')}
        </span>
        <RowMenu
          label={t('records.usage.moreActions')}
          title={t('records.usage.moreActions')}
          className={styles.moreTrigger}
          icon={<><Icon name="download" size={14} /><span>{t('records.usage.moreActions')}</span><Icon name="chevronDown" size={13} /></>}
        >
          <button type="button" role="menuitem" data-usage-export="csv" disabled={!report || loading || !!exporting} title={t('records.usage.exportCsvTitle')} onClick={() => void exportUsageReport('csv')}>
            <Icon name="download" size={14} /><span>{t('records.usage.exportCsv')}</span>
          </button>
          <button type="button" role="menuitem" data-usage-export="json" disabled={!report || loading || !!exporting} title={t('records.usage.exportJsonTitle')} onClick={() => void exportUsageReport('json')}>
            <Icon name="file" size={14} /><span>{t('records.usage.exportJson')}</span>
          </button>
          {onOpenQuota && <button type="button" role="menuitem" onClick={onOpenQuota}>
            <Icon name="connections" size={14} /><span>{t('records.usage.liveQuotas')}</span>
          </button>}
          <button type="button" role="menuitem" onClick={() => openPrice()}>
            <Icon name="settings" size={14} /><span>{t('records.usage.priceSettings')}</span>
          </button>
        </RowMenu>
    </>, actions)}
    <div ref={header} className={styles.header} role="group" aria-label={t('records.usage.filterBarAria')}>
      <DateRangeFilter variant="toolbar" value={range} customFrom={customFrom} customTo={customTo} presets={ranges()} onChange={choosePeriod}
        onCustomRange={(from, to) => { setCustomFrom(from); setCustomTo(to); choosePeriod('custom'); }} />
      {parentLabel && <Button variant="ghost" size="sm" data-period-back="" onClick={restorePeriod}
        icon={<Icon name="arrowLeft" size={14} />}>{t('records.usage.backPeriod', { range: parentLabel })}</Button>}
      <div className={styles.headerFilters}>
        <SearchField className={styles.usageSearch} label={t('records.page.searchLabel')} pageSearch title={searchShortcutHint()} value={search} onChange={onSearchChange} placeholder={t('records.page.searchPlaceholder')} />
        <FilterSelect variant="quiet" label={t('records.usage.toolFilter')} value={toolId} options={[{ value: '', label: t('records.page.allTools') }, ...toolOptions(tools)]} onChange={setToolId} />
        <FilterSelect variant="quiet" label={t('records.usage.modelFilter')} value={model} options={modelOptions} onChange={setModel} />
        <FilterSelect variant="quiet" label={t('records.usage.projectFilter')} value={projectId} options={[{ value: '', label: t('records.page.allProjects') }, { value: '__unknown__', label: t('records.page.noProject') }, ...projects.map((item) => ({ value: item.id, label: item.name }))]} onChange={setProjectId} />
      </div>
      {(toolId || model || projectId || search.trim() || favoriteOnly) && <span className={styles.activeChips} data-usage-active-filters="" aria-label={t('records.page.activeAria')}>
        {search.trim() && <FilterChip size="sm" active className={styles.chip} data-filter-chip="search" title={t('records.page.chipTitle')} onClick={onClearSearch}><span>{t('records.page.chipSearch', { query: search.trim() })}</span><Icon name="close" size={12} /></FilterChip>}
        {favoriteOnly && <FilterChip size="sm" active className={styles.chip} data-filter-chip="favorite" icon={<span aria-hidden="true">★</span>} title={t('records.page.chipTitle')} onClick={onClearFavoriteOnly}><span>{t('records.page.favoriteOnly')}</span><Icon name="close" size={12} /></FilterChip>}
        {toolId && <FilterChip size="sm" active className={styles.chip} data-filter-chip="tool" title={t('records.page.chipTitle')} onClick={() => setToolId('')}><span>{t('records.page.chipTool', { name: toolName(toolId) })}</span><Icon name="close" size={12} /></FilterChip>}
        {model && <FilterChip size="sm" active className={styles.chip} data-filter-chip="model" title={t('records.page.chipTitle')} onClick={() => setModel('')}><span>{t('records.page.chipModel', { name: model })}</span><Icon name="close" size={12} /></FilterChip>}
        {projectId && <FilterChip size="sm" active className={styles.chip} data-filter-chip="project" title={t('records.page.chipTitle')} onClick={() => setProjectId('')}><span>{t('records.page.chipProject', { name: projectId === '__unknown__' ? t('records.page.noProject') : projects.find((item) => item.id === projectId)?.name ?? projectId })}</span><Icon name="close" size={12} /></FilterChip>}
        <Button variant="ghost" size="sm" onClick={() => { setToolId(''); setModel(''); setProjectId(''); onClearSearch(); onClearFavoriteOnly(); }}>{t('records.usage.clearFilters')}</Button>
      </span>}
    </div>

    <QuotaNotice queries={quota.queries} cache={quota.cache} here="usage" onOpen={onOpenQuota && (() => onOpenQuota())} />

    {showBoundary && <div className={styles.boundary} role="group" aria-label={t('records.usage.boundaryAria')} data-expanded={boundaryExpanded || undefined}>
      <span className={styles.boundaryLead}><Icon name="info" size={13} />{t('records.usage.boundaryLead')}</span>
      {visibleBoundary.map((item) => item.onClick
        ? <button key={item.key} type="button" className={styles.boundaryChip} data-tone={item.tone} title={item.title} onClick={item.onClick}>{item.label}</button>
        : <span key={item.key} className={styles.boundaryChip} data-tone={item.tone} title={item.title}>{item.label}</span>)}
      {boundaryItems.length > 1 && <button type="button" className={styles.boundaryToggle} aria-expanded={boundaryExpanded} onClick={() => setBoundaryExpanded((open) => !open)}>
        {boundaryExpanded ? t('records.usage.collapse') : t('records.usage.boundaryMore', { count: hiddenBoundaryCount })}
      </button>}
    </div>}
    {staleRead && report && <div className={styles.staleRead} role="alert">
      <span className={styles.staleReadLead}><Icon name="alert" size={14} />{t('records.usage.staleRead')}</span>
      <span className={styles.staleReadHint}>{t('records.usage.staleReadHint')}</span>
      <Button size="sm" onClick={() => setRetry((value) => value + 1)}>{t('records.usage.retry')}</Button>
    </div>}
    {readError && !report ? <StatePanel state="error" title={t('records.usage.readFailed')} detail={t('records.usage.readFailedHint')} action={<Button size="sm" onClick={() => setRetry((value) => value + 1)}>{t('records.usage.retry')}</Button>} />
    : !report ? <div className={styles.skeleton} role="status" aria-label={t('records.usage.loading')}><span /><span /><span /></div> : empty ? <div className={styles.empty}>
      <span className="empty-symbol"><Icon name="clock" size={20} /></span>
      <h3>{range === 'all' ? t('records.usage.emptyAll') : t('records.usage.emptyRange')}</h3>
      <p>{(toolId || model || projectId || search.trim() || favoriteOnly) ? t('records.usage.emptyFilteredHint') : range === 'all' ? t('records.usage.emptyAllHint') : t('records.usage.emptyRangeHint')}</p>
      <div>{(toolId || model || projectId || search.trim() || favoriteOnly) && <Button size="sm" variant="primary" onClick={() => { setToolId(''); setModel(''); setProjectId(''); onClearSearch(); onClearFavoriteOnly(); }}>{t('records.usage.clearFilters')}</Button>}{range !== '7' && <Button size="sm" onClick={() => choosePeriod('7')}>{t('records.usage.viewWeek')}</Button>}{range !== 'all' && <Button size="sm" onClick={() => choosePeriod('all')}>{t('records.usage.viewAll')}</Button>}</div>
    </div> : totals && <>
      <NativeUsageSummary totals={totals} />
      <section className={styles.summary} aria-label={t('records.usage.summaryAria')}>
        <SummaryMetric selected={shownMetric === 'tokens'} onSelect={metricAction('tokens')} title={t('records.usage.switchMetricTokens')}>
          <small>{t(totals.unknownTokenRecords && knownTokens(totals) ? 'records.native.knownTokens' : 'records.usage.totalTokens')}</small>
          <strong>{formatTotalTokens(totals)}</strong>
          <Delta current={totals.unknownTokenRecords ? null : totals.total} previous={previous?.totals.unknownTokenRecords ? null : previous?.totals.total} label={compare} title={compareTitle} />
        </SummaryMetric>
        <SummaryMetric selected={shownMetric === 'cost'} onSelect={metricAction('cost')} title={t('records.usage.switchMetricCost')}>
          <small>{t(totals.nativeCostUsd != null ? 'records.usage.cost' : 'records.usage.estCost')} <span className={styles.currency}>{report.currency}</span></small>
          <strong title={exactMoney(totals.cost, report.currency)} data-unpriced={totals.cost === null || undefined}>{formatMoney(totals.cost, report.currency)}</strong>
          {totals.unpricedTokens === 0 && !previous?.totals.unpricedTokens && <Delta current={totals.cost} previous={previous?.totals.cost} label={compare} title={compareTitle} />}
        </SummaryMetric>
        <SummaryMetric selected={shownMetric === 'requests'} onSelect={metricAction('requests')} title={t('records.usage.switchCalls')}>
          <small>{t(totals.unknownRequestRecords ? 'records.usage.knownCalls' : 'records.usage.calls')}</small>
          <strong>{requests === null ? t('records.native.unknown') : requests.toLocaleString()}</strong>
          <span className={styles.metricNote}>{totals.unknownRequestRecords ? t('records.usage.sessionsOnly', { count: totals.sessions }) : t('records.usage.sessionsNote', { count: totals.sessions, detail: totals.unknownTokenRecords ? t('records.native.noTokens') : totals.requests ? t('records.usage.perRequest', { amount: formatTokens(totals.total / totals.requests) }) : t('records.usage.noRequests') })}</span>
        </SummaryMetric>
        <SummaryMetric selected={shownMetric === 'cacheRate'} onSelect={metricAction('cacheRate')} title={t('records.usage.switchRate')}>
          <small>{t('records.usage.cacheHit')}</small>
          <strong title={t('records.usage.cacheHitTitle')}>{cache !== null ? formatPercent(cache) : t('records.native.unknown')}</strong>
          <span className={styles.metricNote}>{knownTokens(totals) ? t('records.usage.ioNote', { input: formatTokens(totals.input), output: formatTokens(totals.output) }) : t('records.native.noTokens')}</span>
        </SummaryMetric>
      </section>

      <div className={styles.analysisGrid}>
      <UsageTrend report={report} metric={shownMetric} onMetric={selectMetric} metrics={metrics} now={now}
        tokenPart={tokenPart} onTokenPart={setTokenPart} onInspect={inspectPeriod} />
      <section className={styles.card} aria-labelledby="usage-composition-title">
        <header className={styles.cardHead}><h3 id="usage-composition-title">{t('records.usage.compositionTitle')}</h3></header>
        {knownTokens(totals) ? <Composition totals={totals} /> : <p className={styles.cardHint}>{t('records.native.noTokens')}</p>}
      </section>
      </div>

      <div className={styles.split}>
        <Breakdown report={report} toolName={toolName} filter={{ toolId, model, projectId }}
          view={breakdownView} onView={setBreakdownView}
          onFilter={(next) => { if (next.toolId !== undefined) setToolId(next.toolId); if (next.model !== undefined) setModel(next.model); if (next.projectId !== undefined) setProjectId(next.projectId); }}
          onPrice={openPrice} />
        <section className={styles.card} aria-labelledby="usage-sessions-title">
          <header className={styles.cardHead}><div className={styles.cardTitle}><h3 id="usage-sessions-title">{t('records.usage.topTitle')}</h3></div><span className={styles.cardHint}>Top {report.topSessions.length}</span></header>
          <ol className={styles.sessions} aria-label={t('records.usage.topTitle')}>
            {report.topSessions.map((item) => <li key={item.id}><button type="button" onClick={() => onOpenSession(item.id)} title={t('records.usage.openTitle')}>
              <ToolIcon toolId={item.toolId} size={20} />
              <span className={styles.rankName}><strong title={item.title}>{item.title}</strong><small title={[toolName(item.toolId), item.model, shortDate(item.updatedAt)].filter(Boolean).join(' · ')}>{toolName(item.toolId)}{item.model ? ` · ${item.model}` : ''} · {shortDate(item.updatedAt)}</small></span>
              <span className={styles.rankValue} title={usageDetail(item.totals)}><strong>{usageSummary(item.totals)}</strong><small>{formatMoney(item.totals.cost, report.currency)}</small></span>
            </button></li>)}
          </ol>
        </section>
      </div>
    </>}

    {report && <details className={styles.notes}>
      <summary>{t('records.usage.notesTitle')}</summary>
      <ul>
        <li><b>{t('records.usage.totalTokens')}</b> = {t('records.usage.noteTotal')}</li>
        <li><b>{t('records.usage.timeLabel')}</b>{t('records.usage.noteTime')}</li>
        {/* Merged, untimed, partial, stale and mixed-currency counts live only in the data-boundary bar above. */}
        <li><b>{t('records.usage.costLabel')}</b>{t('records.usage.noteCost')}</li>
        {report.latestEventAt && <li>{t('records.usage.noteLatest', { time: new Date(report.latestEventAt).toLocaleString(dateLocale()) })}</li>}
        {!!report.scans.length && <li>{t('records.usage.noteIndexed', { count: report.scans.reduce((sum, item) => sum + item.sourceCount, 0).toLocaleString(), failed: report.scans.some((item) => item.failedCount) ? t('records.usage.noteIndexedFailed', { count: report.scans.reduce((sum, item) => sum + item.failedCount, 0) }) : '' })}</li>}
      </ul>
      {!!report.priceSources.length && <div className={styles.chips}><b>{t('records.usage.priceSourcesUsed')}</b>{report.priceSources.map((source) => <span className="quiet-chip" key={source}>{source}</span>)}</div>}
      {!!prices.length && <div className={styles.chips}><b>{t('records.usage.priceSourcesSaved')}</b>{prices.map((price) => <button type="button" className="quiet-chip" key={`${price.toolId}:${price.model}`} onClick={() => openPrice(price.toolId, price.model)} title={t('records.usage.priceChipTitle', { input: price.inputPerMillion, output: price.outputPerMillion, read: price.cacheReadPerMillion, write: price.cacheWritePerMillion, currency: price.currency })}>{toolName(price.toolId)} / {price.model}</button>)}</div>}
    </details>}

    {priceTarget && <HistoryPriceDialog initial={priceTarget} tools={tools} prices={prices} report={report}
      onSaved={savedPrice} onClose={() => setPriceTarget(null)} />}
  </div>;
}
