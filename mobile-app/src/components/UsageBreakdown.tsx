import { useMemo, useState, type CSSProperties } from 'react';
import { MatchedText, matchesWords, searchWords } from '@cliora/components/MatchedText';
import type { UsageGroup, UsageReport, UsageTotals } from '@cliora/types/history';
import { useMobileI18n } from '../i18n/mobileI18n';
import { formatCompactCount, formatCompactTokens, formatCurrencyAmount } from '../models/companionModels';
import { BottomSheet } from './BottomSheet';
import { IconChevronDown, IconChevronLeft, IconChevronRight } from './Icons';
import { ToolIcon } from './ToolIcon';
import { IconButton, ListGroup, ListRow, SearchField, Select } from './ui';
import styles from './UsageBreakdown.module.css';

type Measure = 'total' | 'requests' | 'cost';
type Dimension = 'byTool' | 'byModel' | 'byProject';
const PAGE = 8;
const KEYS = ['byTool', 'byModel', 'byProject'] as const;
const MEASURES = ['total', 'requests', 'cost'] as const;

function amount(data: UsageTotals, key: Measure, currency: string) {
  if (key === 'cost') return formatCurrencyAmount(data.cost, currency);
  const unknown = key === 'total' ? data.unknownTokenRecords : data.unknownRequestRecords;
  if (!data[key] && unknown) return '—';
  return key === 'total' ? formatCompactTokens(data.total) : formatCompactCount(data.requests);
}

/** A single finger-sized slider spans the whole chart, including a month of closely spaced bars. */
function UsageChart({ report, measure }: { report: UsageReport; measure: Measure }) {
  const { t, locale } = useMobileI18n();
  const [anchor, setAnchor] = useState<number | null>(null);
  const buckets = report.timeline;
  const format = useMemo(() => new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', {
    month: 'short',
    ...(report.bucket === 'month' ? { year: 'numeric' } : { day: 'numeric' }),
    ...(report.bucket === 'hour' ? { hour: '2-digit', minute: '2-digit', hour12: false } : {}),
  }), [locale, report.bucket]);
  if (!buckets?.length) return null;
  const last = buckets.length - 1;
  const selected = buckets.findIndex(item => item.start === anchor);
  const index = selected < 0 ? last : selected;
  const point = buckets[index];
  const peak = buckets.reduce((max, item) => Math.max(max, item.totals[measure] ?? 0), 0);
  const date = format.format(point.start);
  const value = amount(point.totals, measure, report.currency);
  const move = (at: number) => setAnchor(buckets[at].start);
  return (
    <div className={styles.trend} data-testid="overview-trend">
      <div className={styles.plot} style={{ '--bar-count': buckets.length } as CSSProperties}>
        <div className={styles.bars} aria-hidden="true">
          {buckets.map((bucket, i) => {
            const height = peak ? Math.max(0, bucket.totals[measure] ?? 0) / peak * 100 : 0;
            return (
              <span key={bucket.start} data-selected={i === index || undefined} data-empty={!height || undefined}>
                <i style={{ height: `${height}%` }} />
              </span>
            );
          })}
        </div>
        <input
          type="range"
          min={0}
          max={last}
          value={index}
          aria-label={t('overview.trend')}
          aria-valuetext={`${date} · ${value}`}
          onChange={event => move(event.currentTarget.valueAsNumber)}
          data-testid="overview-usage-cursor"
        />
      </div>
      <div className={styles.readout}>
        <IconButton label={t('overview.previous')} disabled={!index} onClick={() => move(index - 1)} testId="overview-previous">
          <IconChevronLeft size={18} />
        </IconButton>
        <span data-testid="overview-trend-value" role="status">{date} <b>{value}</b></span>
        <IconButton label={t('overview.next')} disabled={index === last} onClick={() => move(index + 1)} testId="overview-next">
          <IconChevronRight size={18} />
        </IconButton>
      </div>
    </div>
  );
}

function BreakdownDetail({ totals, currency }: { totals: UsageTotals; currency: string }) {
  const { t, locale } = useMobileI18n();
  const items = [
    ['total', t('overview.usage.tokens')], ['input', t('overview.input')], ['output', t('overview.output')],
    ['cacheRead', t('overview.cacheRead')], ['cacheWrite', t('overview.cacheWrite')],
    ['requests', t('overview.requests')], ['sessions', t('overview.sessions')],
  ] as const;
  return (
    <dl className={styles.detail}>
      {items.map(([key, label]) => totals[key] != null && (
        <div key={key}>
          <dt>{label}</dt>
          <dd>{(key === 'total' && totals.unknownTokenRecords || key === 'requests' && totals.unknownRequestRecords) && !totals[key]
            ? '—' : totals[key].toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US')}</dd>
        </div>
      ))}
      <div><dt>{t('overview.estimate')}</dt><dd>{formatCurrencyAmount(totals.cost, currency)}</dd></div>
    </dl>
  );
}

function Limits({ totals, mixed }: { totals: UsageTotals; mixed?: string }) {
  const { t } = useMobileI18n();
  const info = [
    totals.unpricedTokens > 0 && t('overview.unpriced', { count: formatCompactTokens(totals.unpricedTokens) }),
    Boolean(totals.unknownTokenRecords || totals.unknownRequestRecords) && t('overview.partial'),
    mixed && t('overview.mixed', { currency: mixed }),
  ].filter(Boolean);
  return info.length ? <p className={styles.caution}>{info.join(' ')}</p> : null;
}

export function UsageBreakdown({ report }: { report: UsageReport }) {
  const { t } = useMobileI18n();
  const [measure, setMeasure] = useState<Measure>('total');
  const [dimension, setDimension] = useState<Dimension>('byTool');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [detail, setDetail] = useState<{ dimension: Dimension; key: string } | 'total' | null>(null);
  const { totals, currency } = report;
  const choices = KEYS.filter(key => report[key]?.length);
  const by = choices.includes(dimension) ? dimension : choices[0];
  const groups = by ? report[by] : [];
  const search = groups.length > PAGE || Boolean(query);
  const rows = useMemo(() => {
    const words = searchWords(query);
    return groups.filter(group => matchesWords(words, group.label, group.model, group.toolId))
      .sort((a, b) => (b.totals[measure] ?? -1) - (a.totals[measure] ?? -1));
  }, [groups, measure, query]);
  const item = detail && detail !== 'total'
    ? report[detail.dimension]?.find(group => group.key === detail.key) : null;
  const shown = detail === 'total' ? totals : item?.totals;
  const dimensions = { byTool: t('overview.byTool'), byModel: t('overview.usage.byModel'), byProject: t('overview.byProject') };
  const labels = { total: t('overview.usage.tokens'), requests: t('overview.requests'), cost: t('overview.estimate') };
  const note = (group: UsageGroup) => [
    measure === 'total'
      ? t('overview.usage.requests', { count: amount(group.totals, 'requests', currency) })
      : t('overview.tokenCount', { count: amount(group.totals, 'total', currency) }),
    by === 'byModel' ? group.toolId : null,
  ].filter(Boolean).join(' · ');

  return (
    <>
      <div data-testid="overview-usage-kpis">
        <div className={styles.measures} role="group" aria-label={t('overview.measure')}>
          {MEASURES.map(key => (
            <button
              type="button"
              key={key}
              aria-pressed={measure === key}
              onClick={() => setMeasure(key)}
              data-testid={`overview-usage-${key}`}
            >
              <strong>{amount(totals, key, currency)}</strong>{' '}
              <span>{key === 'requests' ? t('overview.usage.requests', { count: '' }).trim() : labels[key]}</span>
            </button>
          ))}
        </div>
        <button type="button" className={styles.totals} onClick={() => setDetail('total')} data-testid="overview-usage-summary">
          <span>{t('overview.usage.sessions', { count: formatCompactCount(totals.sessions) })}</span>
          <span>{t('overview.details')} <IconChevronRight size={16} /></span>
        </button>
        <Limits totals={totals} mixed={report.mixedCurrency ? currency : undefined} />
      </div>
      <UsageChart report={report} measure={measure} />
      {by && (
        <div className={styles.groups}>
          <div className={styles.head}>
            <Select
              label={t('overview.dimension')}
              options={choices.map(value => ({ value, label: dimensions[value] }))}
              value={by}
              onChange={value => { setDimension(value); setQuery(''); setLimit(PAGE); }}
              disabled={choices.length < 2}
              testId="overview-usage-by"
            />
            <span>{labels[measure]}</span>
          </div>
          {search && (
            <SearchField label={t('overview.filter')} value={query}
              onChange={value => { setQuery(value); setLimit(PAGE); }} testId="overview-usage-filter" />
          )}
          <ListGroup testId="overview-usage-list">
            {rows.slice(0, limit).map(group => (
              <ListRow
                key={group.key}
                icon={by === 'byTool' ? <ToolIcon toolId={group.toolId ?? group.key} size={32} /> : undefined}
                title={<MatchedText text={group.label} query={query} />}
                wrapTitle={Boolean(query.trim())}
                note={<MatchedText text={note(group)} query={query} />}
                end={amount(group.totals, measure, currency)}
                onClick={() => setDetail({ dimension: by, key: group.key })}
              />
            ))}
          </ListGroup>
          {!rows.length && <p className={styles.none} role="status">{t('overview.noMatch')}</p>}
          {rows.length > limit && (
            <button type="button" className={styles.more} onClick={() => setLimit(limit + PAGE)} data-testid="overview-usage-more">
              {t('overview.more', { count: rows.length - limit })} <IconChevronDown size={16} />
            </button>
          )}
        </div>
      )}
      <BottomSheet
        open={Boolean(shown)}
        title={item?.label ?? t('overview.details')}
        subtitle={item?.model && item.toolId || undefined}
        onClose={() => setDetail(null)}
        testId="overview-usage-detail"
      >
        {shown && (
          <>
            <BreakdownDetail totals={shown} currency={currency} />
            <Limits totals={shown} mixed={report.mixedCurrency ? currency : undefined} />
          </>
        )}
      </BottomSheet>
    </>
  );
}
