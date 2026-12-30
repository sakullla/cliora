import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Segmented } from '../../components/ui';
import type { UsageBucket, UsageReport } from '../../types/history';
import {
  bucketLabel, formatMoney, formatNativeValue, formatPercent, formatTokens, formatTotalTokens, knownTokens,
  nativeUnitLabel, periodValue, tokenParts, trendSeries, type TokenPart, type UsageMetric,
} from './usageFormat';
import styles from './UsageDashboard.module.css';

type MetricOption = { value: UsageMetric; label: string };

export function UsageTrend({ report, metric, onMetric, metrics, now, tokenPart, onTokenPart, onInspect }: {
  report: UsageReport;
  metric: UsageMetric;
  onMetric: (next: UsageMetric) => void;
  metrics: MetricOption[];
  now: number;
  tokenPart: TokenPart | null;
  onTokenPart: (part: TokenPart | null) => void;
  onInspect: (bucket: UsageBucket) => void;
}) {
  const { t } = useTranslation();
  const [active, setActive] = useState<number | null>(null);
  const [width, setWidth] = useState(0);
  const plot = useRef<HTMLDivElement>(null);
  const buckets = report.timeline;
  const tokens = metric === 'tokens';
  const parts = tokenParts();
  const currentPart = tokens && tokenPart ? parts.find(part => part.key === tokenPart) : null;
  const label = currentPart?.label ?? metrics.find(option => option.value === metric)?.label ?? '';
  const { top, ticks, values, peak, average, periods } = useMemo(
    () => trendSeries(buckets, metric, tokenPart, now), [buckets, metric, tokenPart, now],
  );
  const canInspect = report.bucket !== 'hour';
  const multiYear = buckets.length > 0 && new Date(buckets[0].start).getFullYear() !== new Date(buckets[buckets.length - 1].start).getFullYear();
  const bucketTitle = (item: UsageBucket) => bucketLabel(item, report.bucket, true, multiYear);
  const shown = active !== null ? buckets[active] : null;
  const peakBucket = peak === null ? null : buckets[peak];
  const showPlot = !tokens || knownTokens(report.totals);
  useEffect(() => {
    const node = plot.current;
    if (!node) return;
    const measure = () => { if (node.clientWidth) setWidth(node.clientWidth); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [showPlot]);

  useEffect(() => { setActive(null); }, [buckets, metric, tokenPart]);

  function format(value: number, axis = false) {
    if (metric.startsWith('native:')) return axis ? formatNativeValue(value) : `${formatNativeValue(value)} ${nativeUnitLabel(metric.slice(7))}`;
    if (metric === 'cost') {
      if (axis && value > 0 && value < .01) return value.toLocaleString('en-US', { maximumSignificantDigits: 3 });
      return formatMoney(value, report.currency);
    }
    if (metric === 'cacheRate') return formatPercent(value);
    if (metric === 'requests' && !axis) return value.toLocaleString(undefined, { maximumFractionDigits: 1 });
    return formatTokens(value);
  }
  const peakLabel = peakBucket && peak !== null ? format(values[peak]!) : null;
  const periodLabel = report.bucket === 'hour' ? t('records.usage.unitHour') : report.bucket === 'month' ? t('records.usage.unitMonth') : t('records.usage.unitDay');
  const inspectLabel = (bucket: UsageBucket) => t('records.usage.inspectPeriod', { label: bucketTitle(bucket) });
  function canOpen(bucket: UsageBucket) {
    return canInspect && bucket.start <= now && bucket.totals.usageRecords > 0;
  }
  function onKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || !buckets.length) return;
    if (event.key === 'Escape' && active !== null) {
      event.stopPropagation();
      event.preventDefault();
      setActive(null);
      return;
    }
    if (event.key === 'Enter' && shown && canOpen(shown)) {
      event.preventDefault();
      if (!event.repeat) onInspect(shown);
      return;
    }
    const last = buckets.length - 1;
    const moves: Record<string, number> = { ArrowLeft: (active ?? last + 1) - 1, ArrowRight: (active ?? -1) + 1, Home: 0, End: last };
    if (!(event.key in moves)) return;
    event.preventDefault();
    setActive(Math.max(0, Math.min(last, moves[event.key])));
  }
  const maxLabels = Math.max(2, Math.min(report.bucket === 'hour' ? 8 : 10, Math.floor((width || 480) / (multiYear ? 86 : 56))));
  const labelEvery = Math.max(1, Math.ceil(buckets.length / maxLabels));
  const peakText = peakBucket && <>{t('records.usage.peak')} <b>{peakLabel}</b> · {bucketTitle(peakBucket)}</>;
  const marker = shown && active !== null ? (active + .5) / buckets.length : 0;
  const cacheReading = shown && periodValue(shown.totals, 'cacheRate');
  return <section className={styles.card} aria-labelledby="usage-trend-title">
    <header className={styles.cardHead}>
      <h3 id="usage-trend-title">{t('records.usage.trendTitle')}<small>{t(`records.usage.bucket.${report.bucket}`)}</small></h3>
      {metrics.length > 1 && <Segmented<UsageMetric> size="sm" label={t('records.usage.metricAria')} value={metric} onChange={onMetric} options={metrics} />}
    </header>
    {!showPlot ? <p className={styles.cardHint}>{t('records.native.noTokens')}</p> : <>
      <div className={styles.trendStats}>
        {currentPart && <strong>{currentPart.label}</strong>}
        {peakBucket && (canOpen(peakBucket)
          ? <button type="button" className={styles.openPeak} onClick={() => onInspect(peakBucket)} title={inspectLabel(peakBucket)}>
            {peakText}<Icon name="chevronRight" size={13} />
          </button>
          : <span>{peakText}</span>)}
        {average !== null && periods > 1 && <span>{metric === 'cacheRate' ? t('records.usage.overallRate') : t('records.usage.average', { unit: periodLabel })} <b>{format(average)}</b></span>}
      </div>
      <div className={styles.chart} tabIndex={0} role="group" data-trend-metric={metric} data-token-part={currentPart?.key}
        onKeyDown={onKey} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setActive(null); }} onMouseLeave={() => setActive(null)}
        aria-label={`${t('records.usage.chartAria', { count: buckets.length, peak: peakBucket ? t('records.usage.chartPeak', { label: bucketTitle(peakBucket), value: peakLabel }) : '' })} ${label}${canInspect ? ` · ${t('records.usage.inspectHint')}` : ''}`}>
        <div className={styles.yAxis} style={{ minWidth: `max(34px, ${Math.max(...ticks.map(tick => format(tick, true).length))}ch)` }} aria-hidden="true">
          {ticks.map(tick => <span key={tick} style={{ bottom: `${(tick / top) * 100}%` }}>{format(tick, true)}</span>)}
        </div>
        <div className={styles.plot} ref={plot}>
          {average !== null && average > 0 && <div className={styles.averageLine} aria-hidden="true" style={{ bottom: `${Math.min(100, (average / top) * 100)}%` }} />}
          <div className={styles.grid} aria-hidden="true">{ticks.map(tick => <i key={tick} style={{ bottom: `${(tick / top) * 100}%` }} />)}</div>
          <div className={styles.bars} style={{ gridTemplateColumns: `repeat(${buckets.length}, minmax(0, 1fr))`, '--bar-gap': buckets.length > 40 ? '1px' : buckets.length > 16 ? '3px' : '6px' } as CSSProperties}>
            {buckets.map((bucket, index) => {
              const amount = values[index];
              const height = amount !== null && amount > 0 ? Math.max(1.5, (amount / top) * 100) : 0;
              const open = canOpen(bucket);
              const Bar = open ? 'button' : 'div';
              return <Bar key={bucket.start} className={styles.column} data-peak={index === peak || undefined} data-active={active === index || undefined}
                data-future={bucket.start > now || undefined} data-current={bucket.start <= now && now < bucket.end || undefined}
                data-missing={amount === null && bucket.totals.usageRecords > 0 || undefined}
                {...open ? { type: 'button' as const, tabIndex: -1, 'aria-label': inspectLabel(bucket), onClick: () => onInspect(bucket) } : {}}
                onMouseEnter={() => setActive(index)} onPointerDown={() => setActive(index)}>
                {index === peak && <i className={styles.peakMark} aria-hidden="true" style={{ bottom: `${height}%` }} />}
                <div className={styles.stack} style={{ height: `${height}%` }} data-metric={metric}>
                  {tokens && !currentPart
                    ? parts.map(part => bucket.totals[part.key] > 0 && <span key={part.key} data-key={part.key} style={{ flexGrow: bucket.totals[part.key] }} />)
                    : <span data-key={currentPart?.key ?? 'cost'} style={{ flexGrow: 1 }} />}
                </div>
              </Bar>;
            })}
          </div>
          {shown && <div className={styles.tooltip} data-align={marker < .5 ? 'start' : 'end'}
            style={{ '--marker': `${marker * 100}%` } as CSSProperties} role="status">
            <strong>{bucketTitle(shown)}</strong>
            {shown.totals.usageRecords ? <>
              <p data-highlight={tokens && !currentPart || undefined}><span>{t('records.usage.totalTokens')}</span><b>{formatTotalTokens(shown.totals)}</b></p>
              {metric.startsWith('native:') && <p data-highlight=""><span>{nativeUnitLabel(metric.slice(7))}</span><b>{values[active!] === null ? t('records.native.unknown') : formatNativeValue(values[active!]!)}</b></p>}
              {parts.map(part => (shown.totals[part.key] > 0 || currentPart?.key === part.key) && <p key={part.key} data-highlight={currentPart?.key === part.key || undefined}>
                <span><i data-key={part.key} />{part.label}</span><b>{knownTokens(shown.totals) ? formatTokens(shown.totals[part.key]) : t('records.native.unknown')}</b>
              </p>)}
              {metric === 'cacheRate' && <p data-highlight=""><span>{t('records.usage.cacheHit')}</span><b>{cacheReading !== null ? formatPercent(cacheReading) : t('records.native.unknown')}</b></p>}
              <p data-highlight={metric === 'cost' || undefined}><span>{t(shown.totals.nativeCostUsd != null ? 'records.usage.cost' : 'records.usage.estCost')}</span><b>{formatMoney(shown.totals.cost, report.currency)}</b></p>
              <p data-highlight={metric === 'requests' || undefined}><span>{t('records.usage.requests')}</span>
                <b>{periodValue(shown.totals, 'requests') === null ? t('records.native.unknown') : t('records.usage.requestCount', { count: shown.totals.requests.toLocaleString() })}
                  {shown.totals.unknownRequestRecords > 0 && shown.totals.requests > 0 ? t('records.usage.partialUnknown') : ''}{t('records.usage.sessionCount', { count: shown.totals.sessions })}</b>
              </p>
              {canOpen(shown) && <small>{t('records.usage.inspectHint')}</small>}
            </> : <p><span>{shown.start > now ? t('records.usage.future') : t('records.usage.noCalls')}</span></p>}
          </div>}
        </div>
        <div className={styles.xAxis} aria-hidden="true" style={{ gridTemplateColumns: `repeat(${buckets.length}, minmax(0, 1fr))` }}>
          {buckets.map((bucket, index) => <span key={bucket.start}>{index % labelEvery === 0 ? bucketLabel(bucket, report.bucket, false, multiYear) : ''}</span>)}
        </div>
      </div>
      {tokens && <div className={styles.legend} role="group" aria-label={t('records.usage.seriesAria')}>
        {parts.map(part => <button type="button" key={part.key} title={part.hint} aria-pressed={currentPart?.key === part.key}
          onClick={() => onTokenPart(currentPart?.key === part.key ? null : part.key)}><i data-key={part.key} />{part.label}</button>)}
        {currentPart && <button type="button" className={styles.showAll} onClick={() => onTokenPart(null)}>{t('records.usage.allParts')}</button>}
      </div>}
      {metric === 'cost' && <p className={styles.cardHint}>{t('records.usage.costHint')}</p>}
      {metric === 'cacheRate' && <p className={styles.cardHint}>{t('records.usage.cacheHitTitle')}</p>}
      {metric === 'requests' && report.totals.unknownRequestRecords > 0 && <p className={styles.cardHint}>{t('records.usage.knownCalls')}</p>}
    </>}
  </section>;
}
