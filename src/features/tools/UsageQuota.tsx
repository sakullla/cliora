import { uiAdapterFor } from '../../adapters';
import { usageMetricLabel } from '../../adapters/providers';
import { Icon } from '../../components/Icon';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { native, nativeAvailable } from '../../lib/native';
import { confirmAction } from '../../lib/confirm';
import { useFeedback } from '../../lib/toast';
import { BoundedCache } from '../../lib/boundedCache';
import { mapSettled } from '../../lib/mapSettled';
import type { AuthAccount } from '../../types/accounts';
import type { CredentialDraft, DraftTestReport, QueryConfig, UsageCache, UsageMetric, UsagePreset, UsageQuery, UsageQueryDraft, UsageResult, UsageSample } from '../../types/usage';
import { GuideDialog } from '../../components/GuideDialog';
import { CodeEditor } from '../../components/CodeEditor';
import { quotaPreview, quotaShortLabels, quotaTime, quotaTone, usageAmounts, usageLevel, usagePercent, usageReading, usageReset, usageResetShort, usageUnit, usageWindow } from './usageDisplay';
import { BurnDown, depletionBeforeReset } from './UsageBurnDown';
import { QuotaBar } from './QuotaBar';
import { useQuotaPreferences } from './useQuotaAlerts';
import { saveShortcutHint } from '../../lib/shortcut';
import i18n from '../../i18n';
import { useTranslation } from 'react-i18next';
import styles from './UsageQuota.module.css';
import { Button, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/feedback';

function message(e: unknown): string { return errorMessage(e, i18n.t('tools.quota.unavailable')); }
const dateLocale = () => i18n.language === 'en' ? 'en-US' : 'zh-CN';
const date = (value: string) => new Date(value).toLocaleString(dateLocale());
/** Which configurations had a quota last time, so their rows are as tall as they will be before it is read. */
const knownKey = 'cliora:quota-profiles';
function readKnown(): Set<string> {
  try { const ids: unknown = JSON.parse(localStorage.getItem(knownKey) ?? '[]'); return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []); } catch { return new Set(); }
}
function rememberKnown(queries: UsageQuery[]) {
  const ids = [...new Set(queries.flatMap(query => query.config.identity.profileId ?? []))].sort();
  try { const text = JSON.stringify(ids); if (localStorage.getItem(knownKey) !== text) localStorage.setItem(knownKey, text); } catch { /* The rows then grow once. */ }
}
/** How tall the quotas of a configuration were, per layout. How many lines they take depends on their text. */
const heightsKey = 'cliora:quota-heights';
const LAYOUTS_KEPT = 6;
type Heights = Record<string, Array<[layout: string, height: number]>>;
function readHeights(): Heights {
  try { const value: unknown = JSON.parse(localStorage.getItem(heightsKey) ?? '{}'); return value && typeof value === 'object' && !Array.isArray(value) ? value as Heights : {}; } catch { return {}; }
}
const layoutOf = (section: HTMLElement) => `${section.clientWidth}|${document.documentElement.dataset.density ?? ''}|${i18n.language}`;
function knownHeight(profileId: string, section: HTMLElement): number {
  const kept = readHeights()[profileId];
  const height = Array.isArray(kept) ? kept.find(entry => entry?.[0] === layoutOf(section))?.[1] : undefined;
  return typeof height === 'number' && height > 0 && height < 2000 ? height : 0;
}
function rememberHeight(profileId: string, section: HTMLElement) {
  // Fractions count: rounded, every line above would move the rows by up to half a pixel.
  const height = Math.round(section.getBoundingClientRect().height * 100) / 100;
  if (!height || knownHeight(profileId, section) === height) return;
  const heights = readHeights();
  const layout = layoutOf(section);
  const others = Array.isArray(heights[profileId]) ? heights[profileId].filter(entry => entry?.[0] !== layout) : [];
  // Configurations that are gone leave with the list of known ones.
  const known = readKnown();
  const kept = Object.fromEntries(Object.entries(heights).filter(([id]) => known.has(id)));
  try { localStorage.setItem(heightsKey, JSON.stringify({ ...kept, [profileId]: [[layout, height], ...others].slice(0, LAYOUTS_KEPT) })); } catch { /* One line is reserved then. */ }
}
const queryKey = (query: UsageQuery) => `${query.id}:${query.generation}`;
const readingFor = (cache: UsageCache[], query: UsageQuery) => cache.find(item => item.queryId === query.id && item.generation === query.generation);
const retryAfter = (cache: UsageCache | undefined) => Math.max(0, (cache?.nextAllowedAt ?? 0) - Math.floor(Date.now() / 1000));

export function useUsageQuota(active: boolean) {
  const [known] = useState(readKnown);
  const [ready, setReady] = useState(false);
  const [queries, setQueries] = useState<UsageQuery[]>([]);
  const [cache, setCache] = useState<UsageCache[]>([]);
  const [presets, setPresets] = useState<UsagePreset[]>([]);
  const [samples, setSamples] = useState<Record<string, UsageSample[]>>({});
  const [error, setError] = useState('');
  // The menu can close as soon as a command is sent. Its pending state and any error belong to
  // the query rather than the control which sent it, including while a cache read is in flight.
  const commands = useRef(new Set<string>());
  const [pending, setPending] = useState(new Set<string>());
  const [commandErrors, setCommandErrors] = useState(new Map<string, string>());
  const sequence = useRef(0);
  const enabled = useRef(false);
  const inFlight = useRef<Promise<void> | null>(null);
  const requested = useRef(false);
  const presetSnapshot = useRef<UsagePreset[] | null>(null);
  const sampleVersions = useRef(new Map<string, string>());
  const initialQueries = useRef(new BoundedCache<string, Promise<void>>(128));
  const refreshingRef = useRef(false);
  const lastDigest = useRef('');
  const idleTicks = useRef(0);
  const rescheduleRef = useRef<(() => void) | null>(null);
  // A mutation during a read queues a fresh read; timer ticks merely join it.
  const reload = useCallback((force = true): Promise<void> => {
    if (!nativeAvailable || !enabled.current) return Promise.resolve();
    if (force) {
      requested.current = true;
      idleTicks.current = 0;
    }
    if (inFlight.current) return inFlight.current;
    const task = (async () => {
      do {
        const refreshHistory = requested.current;
        requested.current = false;
        const current = sequence.current;
        try {
          const [q, c, p] = await Promise.all([native.listUsageQueries(), native.listUsageCache(), presetSnapshot.current ?? native.usagePresets()]);
          if (current !== sequence.current || !enabled.current) continue;
          const readings = new Map((c ?? []).map(entry => [entry.queryId, entry]));
          const history = await mapSettled(q ?? [], 3, async query => {
            const reading = readings.get(query.id);
            const version = JSON.stringify([query.generation, reading?.success?.measuredAt, reading?.success?.attemptedAt]);
            if (current !== sequence.current || !enabled.current) return null;
            // Never attach a previous account's curve after an edit, a failed
            // identity check, or a race between listing queries and readings.
            if (reading?.generation !== query.generation || !reading.success || reading.authPaused) return null;
            const unchanged = sampleVersions.current.get(query.id) === version;
            if (!refreshHistory && unchanged) return { id: query.id, version, samples: null };
            try { return { id: query.id, version, samples: await native.listUsageSamples(query.id) ?? [] }; }
            catch { return unchanged ? { id: query.id, version, samples: null } : null; }
          });
          if (current !== sequence.current || !enabled.current) continue;
          presetSnapshot.current = p ?? [];
          const anyRefreshing = (c ?? []).some(entry => entry.refreshing);
          const digest = JSON.stringify([q ?? [], c ?? []]);
          if (anyRefreshing || digest !== lastDigest.current) idleTicks.current = 0;
          else idleTicks.current += 1;
          lastDigest.current = digest;
          refreshingRef.current = anyRefreshing;
          setQueries(q ?? []); setCache(c ?? []); setPresets(p ?? []); setError(''); setReady(true);
          rememberKnown(q ?? []);
          const valid = history.flatMap(entry => entry.status === 'fulfilled' && entry.value ? [entry.value] : []);
          sampleVersions.current = new Map(valid.map(entry => [entry.id, entry.version]));
          setSamples(previous => {
            const next: Record<string, UsageSample[]> = {};
            for (const entry of valid) next[entry.id] = entry.samples ?? previous[entry.id] ?? [];
            return next;
          });
        } catch (e) { if (current === sequence.current && enabled.current) { setError(message(e)); setReady(true); } }
      } while (requested.current && enabled.current);
      if (enabled.current) rescheduleRef.current?.();
    })().finally(() => { if (inFlight.current === task) inFlight.current = null; });
    inFlight.current = task;
    return task;
  }, []);
  useEffect(() => {
    enabled.current = active;
    if (!active || !nativeAvailable) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    idleTicks.current = 0;
    const schedule = () => {
      clearTimeout(timer);
      if (disposed || document.visibilityState === 'hidden') return;
      // Active refreshes and recent changes poll every 3s; unchanged idle views back off to 10s -> 30s.
      const backoff = [3_000, 3_000, 3_000, 10_000, 30_000];
      const delay = refreshingRef.current ? 3_000 : backoff[Math.min(idleTicks.current, backoff.length - 1)];
      timer = setTimeout(() => { void poll(); }, delay);
    };
    rescheduleRef.current = schedule;
    const poll = async (first = false) => {
      if (disposed || (!first && document.visibilityState === 'hidden')) return;
      await reload(first);
      schedule();
    };
    const wake = () => {
      if (disposed || document.visibilityState === 'hidden') return;
      idleTicks.current = 0;
      clearTimeout(timer);
      void poll(false);
    };
    void poll(true);
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    return () => {
      disposed = true;
      enabled.current = false;
      requested.current = false;
      rescheduleRef.current = null;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('focus', wake);
      sequence.current++;
    };
  }, [active, reload]);
  const ensureProfile = useCallback((profileId: string, version: number) => {
    const key = `${profileId}:${version}`;
    const previous = initialQueries.current.get(key);
    if (previous) return previous;
    const task = (async () => {
      const query = await native.ensureProfileUsage(profileId, version);
      if (!query) return;
      await reload();
      const caches = await native.listUsageCache();
      const cached = caches?.find(item => item.queryId === query.id && item.generation === query.generation);
      // One initial lookup; subsequent views use the cache and configured refresh policy.
      if (query.config.enabled && !cached?.attemptedAt && !cached?.refreshing) {
        await native.refreshUsageQuery(query.id);
        await reload();
      }
    })().catch(error => {
      initialQueries.current.delete(key);
      throw error;
    });
    initialQueries.current.set(key, task);
    return task;
  }, [reload]);
  const expects = useCallback((profileId: string) => !ready && nativeAvailable && known.has(profileId), [ready, known]);
  const request = async (query: UsageQuery, stop: boolean) => {
    const key = queryKey(query);
    const reading = readingFor(cache, query);
    if (!enabled.current || commands.current.has(key) || !query.config.enabled || stop !== !!reading?.refreshing || (!stop && retryAfter(reading))) return;
    commands.current.add(key);
    setPending(new Set(commands.current));
    setCommandErrors(previous => {
      if (!previous.has(key)) return previous;
      const next = new Map(previous);
      next.delete(key);
      return next;
    });
    const current = sequence.current;
    try {
      if (stop) await native.cancelUsageRefresh(query.id);
      else await native.refreshUsageQuery(query.id);
      await reload();
    } catch (failure) {
      if (current === sequence.current) setCommandErrors(previous => new Map(previous).set(key, message(failure)));
    } finally {
      commands.current.delete(key);
      setPending(new Set(commands.current));
    }
  };
  return { ready, queries, cache, presets, samples, error, reload, ensureProfile, expects, active, request, pending, commandErrors };
}
type QuotaState = ReturnType<typeof useUsageQuota>;
/** The queries shown with one configuration; a built-in one follows the saved version of it. */
export function profileQueries(state: QuotaState, profileId: string, profileVersion: number): UsageQuery[] {
  return state.queries.filter(q => q.config.identity.profileId === profileId && (q.config.program.kind !== 'profile_builtin' || q.config.program.profileVersion === profileVersion));
}
export const queryLabel = (query: UsageQuery) => query.config.program.kind === 'profile_builtin' ? i18n.t('tools.quota.official') : query.config.label;
/** The row and its menu use the same reading, cooldown and cancellation rules. Tick the
 *  countdown locally so retries become available without waiting for the next background poll. */
export function QuotaRefreshAction({ state, query, menu }: { state: QuotaState; query: UsageQuery; menu?: 'single' | 'named' }) {
  const { t } = useTranslation();
  const cache = readingFor(state.cache, query);
  const pending = state.pending.has(queryKey(query));
  const stop = !!cache?.refreshing;
  const cooldown = stop || !query.config.enabled ? 0 : retryAfter(cache);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!state.active || cooldown <= 0) return;
    const timer = window.setTimeout(() => tick(value => value + 1), 1010 - Date.now() % 1000);
    return () => clearTimeout(timer);
  }, [state.active, cooldown]);
  const disabled = pending || !query.config.enabled || cooldown > 0;
  const label = stop ? t('tools.quota.stop') : !query.config.enabled ? t('tools.quota.enableFirst')
    : cooldown > 0 ? t('tools.quota.cooldown', { seconds: cooldown }) : pending ? t('tools.quota.refreshing') : t('tools.quota.refresh');
  const run = () => { if (!disabled) void state.request(query, stop); };
  if (menu) return <button role="menuitem" onClick={run} disabled={disabled}>
    <Icon name={stop ? 'square' : cooldown ? 'clock' : 'refresh'} size={14} />
    <span>{menu === 'named' ? `${label} · ${queryLabel(query)}` : label}</span>
  </button>;
  return <div className={styles.refreshActions}>
    {stop ? <>
      <span className={styles.refreshing} role="status">{t('tools.quota.refreshing')}</span>
      <Button variant="ghost" size="sm" onClick={run} disabled={pending}>{label}</Button>
    </> : <IconButton size="sm" className={styles.refresh} aria-label={label} title={label} onClick={run} disabled={disabled} icon={<Icon name={cooldown ? 'clock' : 'refresh'} size={14} />} />}
  </div>;
}

/** The single renderer for a quota metric. The row summary, the expanded details and the editor's
 *  test report share one layout: the name with what is left and used, one progress bar, then the
 *  reset time. `detail` adds the exact values, window, expiry and trend; the summary keeps only the
 *  warning that the quota runs out before it resets. */
function QuotaMetric({ metric, label, shortLabel, now, samples, detail = false, sharedExpiry = false, outdated }: {
  metric: UsageMetric;
  label: string;
  shortLabel?: string;
  now: number;
  samples?: UsageSample[];
  detail?: boolean;
  /** The expiry is said once for all cards. */
  sharedExpiry?: boolean;
  outdated?: ReactNode;
}) {
  const { t } = useTranslation();
  const { left, used } = usageReading(metric, !detail);
  const expiryText = metric.expiresAt ? t('tools.quota.expiresAt', { time: date(metric.expiresAt) }) : metric.neverExpires && !metric.unlimited ? t('tools.quota.neverExpires') : '';
  const resetText = metric.unlimited ? '' : usageReset(metric, now);
  const windowText = [usageWindow(metric), usageReset(metric, now)].filter(Boolean).join(' · ');
  const depletion = !detail && samples ? depletionBeforeReset(metric, samples, now) : null;
  const { lowPct } = useQuotaPreferences();
  const level = usageLevel(metric, now, lowPct);
  const tone = quotaTone(metric, now, lowPct);
  const amounts = usageAmounts(metric);
  // On a row a quota is one line. Its end says the one thing that matters most: a warning, that the reading
  // is old, or when it resets. The tooltip has all of them.
  if (!detail) return <div className={styles.metricLine} data-quota-metric={metric.id} data-level={level} title={[label, left, used, resetText, expiryText].filter(Boolean).join(' · ')}>
    <QuotaBar inline label={label} shortLabel={shortLabel} percent={usagePercent(metric)} left={left} used={used} level={level} tone={tone} unlimited={metric.unlimited} ariaLabel={t('tools.quota.percentAria', { label })}
      note={outdated || depletion ? <>{outdated && <span className={styles.outdated} data-short={level !== 'normal' || !!depletion || undefined}>{outdated}</span>}{depletion && <span className={styles.depletion} data-quota-depletion><Icon name="alert" size={12} /><span>{t('tools.burnDown.beforeReset', { duration: depletion })}</span></span>}</> : level === 'normal' && resetText ? <span className={styles.reset} title={`${usageResetShort(metric, now)} · ${resetText}`}>{usageResetShort(metric, now)}</span> : undefined} />
  </div>;
  return <div className={styles.summaryMetric} title={t(`tools.quota.subject.${metric.subject}`) + t('tools.quota.unitSuffix', { unit: usageUnit(metric) })} data-quota-metric={metric.id} data-detail data-level={level}>
    <QuotaBar stacked label={label} percent={usagePercent(metric)} left={left} used={usageReading(metric, true).used} level={level} tone={tone} unlimited={metric.unlimited} ariaLabel={t('tools.quota.percentAria', { label })} />
    <>
      {amounts.length > 0 && <span className={styles.values}>{amounts.map(amount => <span key={amount}>{amount}</span>)}</span>}
      {metric.missingReason && metric.missingReason !== left && <small>{metric.missingReason}</small>}
      {windowText && <small>{windowText}</small>}
      {!sharedExpiry && expiryText && <small>{expiryText}</small>}
    </>
    {samples && <BurnDown metric={metric} label={label} samples={samples} now={now} />}
  </div>;
}
/** Several limits of one plan end together: the same date on every card says nothing new. */
const expiryOfAll = ({ metrics }: UsageResult) => metrics.length > 1 && metrics.every(metric => metric.expiresAt === metrics[0].expiresAt) ? metrics[0].expiresAt : null;
/** `expiryShown`: the place around the cards says an expiry that all of them share. */
export function UsageMetrics({ result, now = Date.now(), program, samples, expiryShown = false }: { result: UsageResult; now?: number; program?: QueryConfig['program']; samples?: UsageSample[]; expiryShown?: boolean }) {
  const sharedExpiry = !!expiryOfAll(result);
  return <div className={styles.summaryMetrics}>
    {result.metrics.map(metric => <QuotaMetric key={metric.id} detail sharedExpiry={sharedExpiry && expiryShown} metric={metric} label={usageMetricLabel(program, metric)} now={now} samples={samples} />)}
    {result.errors.map((e, i) => <p className={styles.error} key={i}>{e.message}</p>)}
  </div>;
}
/** `edit` opens the editor from the row menu: a query id, or `new`. */
export function ProfileQuota({ profileId, profileVersion, profileAccountId, toolId, state, edit = null, onEditClose }: { profileId: string; profileVersion: number; profileAccountId?: string; toolId?: string; state: QuotaState; edit?: string | null; onEditClose?: () => void }) {
  const { t } = useTranslation();
  const { lowPct } = useQuotaPreferences();
  // The query as it was when the editor opened: a background read must not replace a draft.
  const [editing, setEditing] = useState<UsageQuery | 'new' | null>(null);
  useEffect(() => { setEditing(!edit || !nativeAvailable ? null : edit === 'new' ? 'new' : state.queries.find(query => query.id === edit) ?? null); }, [edit]);
  const closeEditor = () => { setEditing(null); onEditClose?.(); };
  const [expanded, setExpanded] = useState(new Set<string>());
  const [error, setError] = useState('');
  const queries = profileQueries(state, profileId, profileVersion);
  useEffect(() => {
    let live = true;
    if (nativeAvailable) void state.ensureProfile(profileId, profileVersion).catch(e => { if (live) setError(message(e)); });
    return () => { live = false; };
  }, [profileId, profileVersion, state.ensureProfile]);
  const section = useRef<HTMLElement>(null);
  const expected = !queries.length && state.expects(profileId);
  const readings = queries.map(q => readingFor(state.cache, q));
  const arriving = expected || queries.some((q, index) => q.config.enabled && !readings[index]?.success && !readings[index]?.errors.length && !readings[index]?.authPaused);
  const settled = queries.length > 0 && !arriving && !expanded.size && !error && !state.error;
  const [room, setRoom] = useState(0);
  useLayoutEffect(() => { setRoom(arriving && section.current ? knownHeight(profileId, section.current) : 0); }, [arriving, profileId]);
  useEffect(() => {
    const node = section.current;
    if (!settled || !node) return;
    const observer = new ResizeObserver(() => rememberHeight(profileId, node));
    observer.observe(node);
    return () => observer.disconnect();
  }, [settled, profileId]);
  return <section ref={section} lang={i18n.language} style={arriving && room ? { minHeight: room } : undefined} className={styles.quota} aria-label={t('tools.quota.label')} data-empty={queries.length === 0 && !error && !state.expects(profileId)}>
    {expected && <div className={styles.expected} style={room ? { height: 0 } : undefined} aria-hidden="true" />}
    {!nativeAvailable && queries.length > 0 && <small>{t('tools.quota.nativeUnavailable')}</small>}
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {queries.map(q => {
      const cache = readingFor(state.cache, q);
      const now = Date.now();
      const snapshot = cache?.success;
      // Age alone makes a reading outdated. A refresh that really failed says so with its own reason below.
      const stale = !!snapshot?.measuredAt && now - Date.parse(snapshot.measuredAt) > Math.max(300, q.config.refreshIntervalSeconds * 2) * 1000;
      const commandError = state.commandErrors.get(queryKey(q));
      const metrics = snapshot?.result.metrics ?? [];
      const { primary, more, alerts } = quotaPreview(metrics, now, lowPct);
      const labels = primary.map(metric => usageMetricLabel(q.config.program, metric));
      const shortLabels = quotaShortLabels(labels);
      const label = queryLabel(q);
      const hasReadings = primary.length > 0;
      // Beside a failure the numbers above are the last good ones, so their time is said in the open.
      const lastReading = hasReadings && snapshot?.measuredAt ? t('tools.quotaState.lastReading', { time: quotaTime(snapshot.measuredAt, now) }) : '';
      const noticeIndex = Math.max(0, primary.findIndex(metric => usageLevel(metric, now, lowPct) === 'normal'));
      const notice = !q.config.enabled ? <span className={styles.updated}>{t('tools.quota.disabled')}</span>
        : stale && snapshot?.measuredAt && <span className={styles.updated} title={t('tools.quota.updatedExpired', { time: date(snapshot.measuredAt) })}>
          <Icon name="clock" size={12} /><span>{t('tools.quota.expired')}</span>
        </span>;
      return <div className={styles.query} data-stale={stale || !snapshot || undefined} data-notice={!!(commandError || cache?.errors.length || snapshot?.result.errors.length || cache?.authPaused) || undefined} data-refreshing={cache?.refreshing || undefined} data-unread={!hasReadings || undefined} data-named={queries.length > 1 || !hasReadings || undefined} key={q.id}>
        {/* The readings open their own details, so there is one place to press and no second row of buttons. */}
        <details className={styles.quotaDetails} onToggle={event => { const open = event.currentTarget.open; setExpanded(previous => { const next = new Set(previous); if (open) next.add(q.id); else next.delete(q.id); return next; }); }}>
          <summary data-quota-summary title={[label, t('tools.quota.detail'), snapshot?.measuredAt && t(stale ? 'tools.quota.updatedExpired' : 'tools.quota.updatedAt', { time: quotaTime(snapshot.measuredAt, now) })].filter(Boolean).join(' · ')}>
            {/* The plan is named where a configuration has several; one plan is named by its lines, and by the tooltip. */}
            <span className={styles.queryName} data-implied={queries.length < 2 && hasReadings || undefined} title={label}><span>{label}</span></span>
            <Icon name="chevronDown" size={14} className={styles.collapseIcon} />
            <span className="sr-only">{t('tools.quota.detail')}</span>
            {hasReadings ? <div className={styles.lines}>
              {primary.map((metric, index) => <QuotaMetric
                key={metric.id}
                metric={metric}
                outdated={index === noticeIndex ? notice : undefined}
                label={labels[index]}
                shortLabel={shortLabels[index]}
                now={now}
                samples={state.samples[q.id] ?? []}
              />)}
              {more > 0 && <span className={styles.more} data-alerts={alerts || undefined}>
                {alerts ? t('tools.quota.moreAlerts', { count: more, alerts }) : t('tools.quota.more', { count: more })}
              </span>}
            </div> : <small className={styles.noReading} data-awaited={!snapshot && !cache?.errors.length && !cache?.authPaused && q.config.enabled || undefined}>
              {cache?.refreshing ? t('tools.quota.querying') : !q.config.enabled ? t('tools.quota.enableFirst') : t('tools.quota.noData')}
            </small>}
          </summary>
          {snapshot && expanded.has(q.id) && <UsageMetrics expiryShown result={snapshot.result} now={now} program={q.config.program} samples={state.samples[q.id] ?? []} />}
          <div className={styles.metadata}>{q.config.program.kind === 'profile_builtin' && <small className={styles.linked}>{t('tools.quota.linked')}</small>}<small>{!q.config.enabled ? t('tools.quota.disabled') : q.config.refreshIntervalSeconds ? t('tools.quota.autoRefresh', { minutes: q.config.refreshIntervalSeconds / 60 }) : t('tools.quota.manual')}</small>{snapshot?.measuredAt && <small>{t('tools.quota.lastSuccess', { time: date(snapshot.measuredAt) })}</small>}{cache?.attemptedAt && cache.errors.length > 0 && <small>{t('tools.quota.lastAttempt', { time: date(cache.attemptedAt) })}</small>}{snapshot && expiryOfAll(snapshot.result) && <small>{t('tools.quota.expiresAt', { time: date(expiryOfAll(snapshot.result)!) })}</small>}<small title={snapshot?.source}>{t('tools.quota.source', { site: q.config.site.replace(/^https:\/\//, '') })}</small></div>
        </details>
        <QuotaRefreshAction state={state} query={q} />
        {commandError && <p role="alert" className={styles.error}>{commandError}</p>}
        {cache?.authPaused && <p className={styles.error}>{[t('tools.quota.authPaused'), !cache.errors.length && lastReading].filter(Boolean).join(' · ')}</p>}
        {!!cache?.errors.length && <p role="alert" className={styles.error}>{[cache.errors.map(e => e.message).join(t('tools.quota.errorSeparator')), lastReading].filter(Boolean).join(' · ')}</p>}
        {!!snapshot?.result.errors.length && <p role="alert" className={styles.error}>{snapshot.result.errors.map(e => e.message).join(t('tools.quota.errorSeparator'))}</p>}
      </div>;
    })}
    {editing && <QuotaEditor key={typeof editing === 'string' ? 'new' : editing.id} profileId={profileId} profileAccountId={profileAccountId} toolId={toolId} query={editing === 'new' ? null : editing} presets={state.presets} onClose={closeEditor} onSaved={() => { closeEditor(); void state.reload(); }} />}
  </section>;
}
function fromQuery(query: UsageQuery): UsageQueryDraft {
  return { id: query.id, expectedVersion: query.version, config: structuredClone(query.config), credentials: query.credentials.map(c => ({ name: c.name, allowedOrigins: [...c.allowedOrigins], value: { kind: 'keep' } })) };
}
function fromPreset(p: UsagePreset, profileId: string): UsageQueryDraft {
  return { id: null, expectedVersion: null, config: { ...structuredClone(p.config), identity: { ...p.config.identity, profileId } }, credentials: p.credentials.map(c => ({ name: c.name, allowedOrigins: [...c.allowedOrigins], value: { kind: 'replace', secret: '' } })) };
}
function empty(profileId: string): UsageQueryDraft {
  return { id: null, expectedVersion: null, config: { schemaVersion: 1, label: i18n.t('tools.quota.customLabel'), site: 'https://your-site.example', identity: { accountId: null, contextId: null, profileId, subject: 'account', subjectId: null }, program: { kind: 'javascript', source: i18n.t('tools.quota.customScript') }, parameters: {}, targets: [{ origin: 'https://your-site.example', allowPrivateNetwork: false }], enabled: true, refreshIntervalSeconds: 0 }, credentials: [] };
}
export function QuotaEditor({ profileId, profileAccountId, toolId, query, presets, onClose, onSaved }: { profileId: string; profileAccountId?: string; toolId?: string; query: UsageQuery | null; presets: UsagePreset[]; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation();
  const { setNotice, setWarning } = useFeedback();
  const available = presets.filter(p => p.config.program.kind !== 'official' || !toolId || p.config.program.tool === toolId);
  const [initial] = useState(() => {
    const draft = query ? fromQuery(query) : available[0] ? fromPreset(available[0], profileId) : empty(profileId);
    return { draft, parameters: JSON.stringify(draft.config.parameters, null, 2), presetId: query ? '' : available[0]?.id ?? 'custom' };
  });
  const [draft, setDraft] = useState(initial.draft);
  const [parameters, setParameters] = useState(initial.parameters);
  const [presetId, setPresetId] = useState(initial.presetId);
  const [accounts, setAccounts] = useState<AuthAccount[]>([]);
  const [accountsFailed, setAccountsFailed] = useState(false);
  const [accountRetry, setAccountRetry] = useState(0);
  const [error, setError] = useState('');
  const [report, setReport] = useState<DraftTestReport | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState<'save' | 'delete' | null>(null);
  const resultView = useRef<HTMLElement>(null);
  const revision = useRef(0);
  const mounted = useRef(true);
  const execution = useRef<string | null>(null);
  const original = useRef(initial);
  const preset = available.find(p => p.id === presetId);
  const official = draft.config.program.kind === 'official' ? draft.config.program : null;
  const profileLinked = draft.config.program.kind === 'profile_builtin';
  const officialUi = official ? uiAdapterFor(official.tool).officialUsage : null;
  const accountRequired = !!officialUi?.accountRequired;
  const eligible = accounts.filter(a => a.toolId === official?.tool && a.context && a.state === 'signed_in' && !a.pendingLogin && a.id === profileAccountId);
  const selectedAccount = eligible.find(a => a.id === draft.config.identity.accountId && a.context!.id === draft.config.identity.contextId);
  useEffect(() => {
    let live = true;
    setAccounts([]);
    setAccountsFailed(false);
    if (accountRequired) void native.listAccounts().then(items => {
      if (live) setAccounts(items ?? []);
    }).catch(() => { if (live) setAccountsFailed(true); });
    return () => { live = false; };
  }, [official?.tool, accountRequired, accountRetry]);
  useLayoutEffect(() => { if (report) resultView.current?.scrollIntoView({ block: 'start' }); }, [report]);
  function invalidate() {
    revision.current++;
    setReport(null);
    setTesting(false);
    if (execution.current) void native.cancelUsageTest(execution.current).catch(() => {});
    execution.current = null;
  }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      revision.current++;
      if (execution.current) void native.cancelUsageTest(execution.current).catch(() => {});
    };
  }, []);
  function edit(next: UsageQueryDraft) { invalidate(); setError(''); setDraft(next); }
  function config(next: Partial<QueryConfig>) { edit({ ...draft, config: { ...draft.config, ...next } }); }
  function credential(index: number, next: Partial<CredentialDraft>) {
    edit({ ...draft, credentials: draft.credentials.map((item, i) => i === index ? { ...item, ...next } : item) });
  }
  async function canDiscard(baseline: typeof initial) {
    if (saving) return false;
    // Compare only on exit, so editing a large script doesn't serialize it at every keystroke.
    if (presetId === baseline.presetId && parameters === baseline.parameters && JSON.stringify(draft) === JSON.stringify(baseline.draft)) return true;
    const rev = revision.current;
    return confirmAction(t('tools.workspace.discardMessage'), () => mounted.current && revision.current === rev, {
      title: t('common.app.leaveDirtyTitle'), confirmLabel: t('common.app.leaveDirtyConfirm'), destructive: true,
    });
  }
  async function close() {
    if (!await canDiscard(initial)) return;
    invalidate();
    onClose();
  }
  async function switchPreset(id: string) {
    if (presetId === id || !await canDiscard(original.current)) return;
    const choice = available.find(p => p.id === id);
    const template = id === '' && query ? fromQuery(query) : choice ? fromPreset(choice, profileId) : empty(profileId);
    const next = { ...template, id: draft.id, expectedVersion: draft.expectedVersion };
    const text = JSON.stringify(next.config.parameters, null, 2);
    original.current = { draft: next, parameters: text, presetId: id };
    edit(next);
    setParameters(text);
    setPresetId(id);
  }
  function materialize(configOnly = false): UsageQueryDraft {
    if (!draft.config.label.trim()) throw new Error(t('tools.quota.nameRequired'));
    if (accountRequired && !selectedAccount) throw new Error(t('tools.quota.officialAccountPlaceholder'));
    if (!draft.config.site.trim()) throw new Error(t('tools.quota.siteRequired'));
    for (const [i, item] of (configOnly ? [] : draft.credentials).entries()) {
      const index = i + 1;
      if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(item.name) || draft.credentials.slice(0, i).some(c => c.name === item.name)) {
        throw new Error(t('tools.quota.credentialInvalid', { index }));
      }
      const saved = query?.credentials.find(c => c.name === item.name);
      if (item.value.kind === 'keep' && (!saved || item.allowedOrigins.some(origin => !saved.allowedOrigins.includes(origin)))) {
        throw new Error(t('tools.quota.credentialReplace', { index }));
      }
      if (item.value.kind === 'replace' && !item.value.secret) throw new Error(t('tools.quota.credentialRequired', { index }));
      if (!item.allowedOrigins.length || new Set(item.allowedOrigins).size !== item.allowedOrigins.length
        || item.allowedOrigins.some(origin => !origin || !draft.config.targets.some(target => target.origin === origin))) {
        throw new Error(t('tools.quota.credentialTargetInvalid', { index }));
      }
    }
    let parsed: unknown;
    // A parser diagnostic can contain a fragment of the draft. Keep it out of errors.
    try { parsed = JSON.parse(parameters); } catch { throw new Error(t('tools.quota.parametersInvalid')); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(t('tools.quota.parametersInvalid'));
    return { ...draft, config: { ...draft.config, parameters: parsed as QueryConfig['parameters'] } };
  }
  async function test() {
    invalidate(); setError('');
    const rev = revision.current;
    let id: string | null = null;
    try {
      const current = materialize();
      setTesting(true);
      id = await native.createUsageTest();
      if (!mounted.current || rev !== revision.current) { await native.cancelUsageTest(id); return; }
      execution.current = id;
      const result = await native.testUsageQuery(id, rev, current);
      if (mounted.current && rev === revision.current && result.execution.executionId === id && result.execution.draftRevision === rev) setReport(result);
    } catch (e) { if (mounted.current && rev === revision.current) setError(message(e)); }
    finally { if (mounted.current && rev === revision.current) { setTesting(false); execution.current = null; } }
  }
  function saved(cleanupPending: boolean, deleted: boolean) {
    if (!mounted.current) return;
    if (cleanupPending) setWarning(t('tools.quota.cleanupPending'));
    else setNotice(t(deleted ? 'tools.quota.deleted' : 'tools.quota.saved'));
    onSaved();
  }
  async function save() {
    if (saving) return;
    invalidate();
    setError('');
    try {
      const current = materialize();
      setSaving('save');
      const result = await native.saveUsageQuery(current);
      saved(result.credentialCleanupPending, false);
    } catch (e) { if (mounted.current) setError(message(e)); }
    finally { if (mounted.current) setSaving(null); }
  }
  async function remove() {
    if (!query || saving) return;
    const rev = revision.current;
    const accepted = await confirmAction(t('tools.quota.deleteHint', { name: queryLabel(query) }),
      () => mounted.current && revision.current === rev,
      { title: t('tools.quota.deleteTitle'), confirmLabel: t('tools.quota.delete'), destructive: true });
    if (!accepted) return;
    invalidate();
    setSaving('delete');
    setError('');
    try {
      const result = await native.deleteUsageQuery(query.id, query.version);
      saved(result.credentialCleanupPending, true);
    } catch (e) { if (mounted.current) setError(message(e)); }
    finally { if (mounted.current) setSaving(null); }
  }
  async function copyScript() {
    const rev = revision.current;
    try {
      const source = await native.usageBuiltinScript(materialize(true).config);
      if (mounted.current && rev === revision.current) config({ program: { kind: 'javascript', source } });
    } catch (e) { if (mounted.current && rev === revision.current) setError(message(e)); }
  }
  function changeSite(site: string) {
    const previous = draft.config.site;
    const next = {
      ...draft,
      config: { ...draft.config, site, targets: draft.config.targets.map(item => item.origin === previous ? { ...item, origin: site } : item) },
      credentials: draft.credentials.map(item => ({ ...item, allowedOrigins: item.allowedOrigins.map(o => o === previous ? site : o) })),
    };
    try {
      const values = JSON.parse(parameters);
      if (values?.site === previous) setParameters(JSON.stringify({ ...values, site }, null, 2));
    } catch { /* Preserve invalid draft text. */ }
    edit(next);
  }
  function addCredential() {
    const used = new Set(draft.credentials.map(c => c.name));
    let index = 1;
    while (used.has(`token_${index}`)) index++;
    edit({ ...draft, credentials: [...draft.credentials, { name: `token_${index}`, allowedOrigins: [], value: { kind: 'replace', secret: '' } }] });
  }
  const line = report?.error?.scriptLine;
  const disabled = !!saving || !nativeAvailable;
  const interval = draft.config.refreshIntervalSeconds;
  const intervals = [60, 300, 900, 1800, 3600];
  if (interval && !intervals.includes(interval)) intervals.push(interval);
  return <GuideDialog open title={t('tools.quota.editorTitle')} hint={t('tools.quota.editorHint')}
    closeDisabled={!!saving} onClose={() => void close()} footer={<>
      {error && <p role="alert" className={`${styles.error} ${styles.footerError}`}>{error}</p>}
      {query && <Button variant="ghost" className={styles.deleteQuery} icon={<Icon name="trash" size={15} />}
        disabled={disabled} loading={saving === 'delete'} onClick={() => void remove()}>{t('tools.quota.delete')}</Button>}
      <span className="dialog-footer-gap" />
      {testing ? <Button disabled={disabled} onClick={invalidate}>{t('tools.quota.cancelTest')}</Button>
        : <Button disabled={disabled} icon={<Icon name="play" size={15} />} onClick={() => void test()}>{t('tools.quota.test')}</Button>}
      <Button variant="primary" disabled={disabled} loading={saving === 'save'} data-dialog-save title={saveShortcutHint()}
        onClick={() => void save()}>{t('tools.quota.save')}</Button>
    </>}>
    <fieldset className={styles.editor} disabled={disabled} data-quota-editor="">
      <div className={styles.editorFields}>
        <label>{t('tools.quota.preset')}
          <select aria-label={t('tools.quota.preset')} value={presetId} onChange={e => void switchPreset(e.target.value)}>
            {query && <option value="">{t('tools.quota.presetSaved')}</option>}
            {available.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
            <option value="custom">{t('tools.quota.presetCustom')}</option>
          </select>
        </label>
        <label>{t('tools.quota.queryName')}<input aria-label={t('tools.quota.queryName')} value={draft.config.label} onChange={e => config({ label: e.target.value })} /></label>
        {!official && !profileLinked && <label>{t('tools.quota.site')}
          <input aria-label={t('tools.quota.siteAria')} spellCheck={false} value={draft.config.site} onChange={e => changeSite(e.target.value)} />
        </label>}
        <div className={styles.schedule}>
          <label>{t('tools.quota.autoRefreshLabel')}
            <select aria-label={t('tools.quota.autoRefreshLabel')} disabled={!!official && !officialUi?.automaticRefresh}
              value={interval} onChange={e => config({ refreshIntervalSeconds: Number(e.target.value) })}>
              <option value={0}>{t('tools.quota.refreshOff')}</option>
              {intervals.map(n => <option key={n} value={n}>{t('tools.quota.refreshEvery', { minutes: n / 60 })}</option>)}
            </select>
          </label>
          <label className={styles.check}>
            <input type="checkbox" checked={draft.config.enabled} onChange={e => config({ enabled: e.target.checked })} />
            {t('tools.quota.enableQuery')}
          </label>
        </div>
      </div>
      {profileLinked && <p>{t('tools.quota.linkedNote')}</p>}
      {(preset || official) && <p>{preset?.description ?? available.find(p => p.config.program.kind === 'official' && p.config.program.tool === official?.tool)?.description}</p>}
      {accountRequired && <label>{t('tools.quota.officialAccount')}
        <select aria-label={t('tools.quota.officialAccount')} value={draft.config.identity.accountId && draft.config.identity.contextId ? `${draft.config.identity.accountId}:${draft.config.identity.contextId}` : ''} onChange={e => {
          const account = eligible.find(a => `${a.id}:${a.context!.id}` === e.target.value);
          config({ identity: { ...draft.config.identity, accountId: account?.id ?? null, contextId: account?.context?.id ?? null } });
        }}>
          <option value="">{t('tools.quota.officialAccountPlaceholder')}</option>
          {draft.config.identity.accountId && !selectedAccount && <option value={`${draft.config.identity.accountId}:${draft.config.identity.contextId}`} disabled>{t('tools.quota.bindingLost')}</option>}
          {eligible.map(a => <option key={a.id} value={`${a.id}:${a.context!.id}`}>{a.label}{a.identity?.email ? ` · ${a.identity.email}` : ''}</option>)}
        </select>
        <small>{t('tools.quota.accountHint')}</small>
      </label>}
      {accountsFailed && accountRequired && <div className={styles.editorHeading}>
        <p className={styles.error} role="alert">{t('tools.quota.accountsFailed')}</p>
        <Button size="sm" onClick={() => setAccountRetry(i => i + 1)}>{t('tools.quota.retryAccounts')}</Button>
      </div>}
      {!official && !profileLinked && <>
        {draft.config.program.kind === 'builtin' ? <Button size="sm" className={styles.scriptCopy} icon={<Icon name="copy" size={14} />} onClick={() => void copyScript()}>{t('tools.quota.copyScript')}</Button>
          : draft.config.program.kind === 'javascript' && <div className={styles.codeField}>
            <h3>JavaScript · async query(ctx)</h3>
            <CodeEditor format="javascript" label={t('tools.quota.scriptEditorLabel')} value={draft.config.program.source}
              onChange={source => config({ program: { kind: 'javascript', source } })} readOnly={!!saving} errorLine={line} />
            <small>{t('tools.quota.scriptHint')}</small>
          </div>}
        <details>
          <summary>{t('tools.quota.targetsSummary')}</summary>
          {draft.config.targets.map((target, i) => <div className={styles.target} key={i}>
            <label>{t('tools.quota.targetOrigin')}
              <input aria-label={t('tools.quota.targetAria', { index: i + 1 })} value={target.origin}
                onChange={e => config({ targets: draft.config.targets.map((item, j) => i === j ? { ...item, origin: e.target.value } : item) })} />
            </label>
            <label className={styles.check}>
              <input type="checkbox" checked={target.allowPrivateNetwork}
                onChange={e => config({ targets: draft.config.targets.map((item, j) => i === j ? { ...item, allowPrivateNetwork: e.target.checked } : item) })} />
              {t('tools.quota.targetPrivate')}
            </label>
            <Button variant="ghost" size="sm" onClick={() => config({ targets: draft.config.targets.filter((_, j) => j !== i) })}>{t('tools.quota.targetRemove')}</Button>
          </div>)}
          <Button size="sm" disabled={draft.config.targets.length >= 16} onClick={() => config({ targets: [...draft.config.targets, { origin: '', allowPrivateNetwork: false }] })}>{t('tools.quota.targetAdd')}</Button>
          <div className={styles.editorFields}>
            <label>{t('tools.quota.subjectLabel')}
              <select value={draft.config.identity.subject} onChange={e => config({ identity: { ...draft.config.identity, subject: e.target.value as QueryConfig['identity']['subject'] } })}>
                {(['account', 'plan', 'key', 'extra'] as const).map(subject => <option key={subject} value={subject}>{t(`tools.quota.subject.${subject}`)}</option>)}
              </select>
            </label>
            <label>{t('tools.quota.subjectId')}
              <input value={draft.config.identity.subjectId ?? ''} onChange={e => config({ identity: { ...draft.config.identity, subjectId: e.target.value || null } })} />
            </label>
          </div>
        </details>
        <section aria-label={t('tools.quota.credentials')}>
          <div className={styles.editorHeading}>
            <h3>{t('tools.quota.credentials')}</h3>
            <Button size="sm" disabled={draft.credentials.length >= 16} icon={<Icon name="plus" size={14} />} onClick={addCredential}>{t('tools.quota.credentialAdd')}</Button>
          </div>
          {draft.credentials.map((c, i) => {
            const saved = query?.credentials.find(item => item.name === c.name);
            const reenter = c.value.kind === 'keep' && (!saved || c.allowedOrigins.some(o => !saved.allowedOrigins.includes(o)));
            const instructions = preset?.credentials.find(p => p.name === c.name)?.instructions;
            return <div className={styles.credential} key={i}>
              <label>{t('tools.quota.credentialName')}
                <input aria-label={t('tools.quota.credentialNameAria', { index: i + 1 })} value={c.name} spellCheck={false}
                  onChange={e => credential(i, { name: e.target.value })} />
              </label>
              <label>{t('tools.quota.credentialValue')}
                <input type="password" autoComplete="new-password" aria-label={t('tools.quota.credentialValueAria', { index: i + 1 })}
                  value={c.value.kind === 'replace' ? c.value.secret : ''}
                  placeholder={c.value.kind === 'keep' && !reenter ? t('tools.quota.credentialRetained') : undefined}
                  onChange={e => credential(i, { value: !e.target.value && saved && !presetId ? { kind: 'keep' } : { kind: 'replace', secret: e.target.value } })} />
              </label>
              {reenter ? <small className={styles.replaceHint}>{t('tools.quota.credentialReplace', { index: i + 1 })}</small>
                : c.value.kind === 'keep' ? <small>{t('tools.quota.credentialKeep')}</small> : instructions && <small>{instructions}</small>}
              <label className={styles.originField}>{t('tools.quota.credentialOrigins')}
                <textarea rows={2} spellCheck={false} aria-label={t('tools.quota.credentialOriginsAria', { index: i + 1 })} value={c.allowedOrigins.join('\n')}
                  onChange={e => credential(i, { allowedOrigins: e.target.value.split('\n') })} />
              </label>
              <Button variant="ghost" size="sm" onClick={() => edit({ ...draft, credentials: draft.credentials.filter((_, j) => j !== i) })}>{t('tools.quota.credentialRemove')}</Button>
            </div>;
          })}
        </section>
        <div className={styles.codeField}>
          <h3>{t('tools.quota.parameters')}</h3>
          <CodeEditor format="json" label={t('tools.quota.parametersEditorLabel')} value={parameters}
            onChange={v => { invalidate(); setError(''); setParameters(v); }} readOnly={!!saving} compact />
        </div>
      </>}
      {report && <section ref={resultView} className={styles.report} aria-label={t('tools.quota.reportLabel')}>
        <h3>{t('tools.quota.reportLabel')}</h3>
        {report.error && <p role="alert" className={styles.error}>{report.error.message}{line ? t('tools.quota.reportLine', { line }) : ''}</p>}
        <p role="status">{t('tools.quota.reportMeta', { stage: report.stage, ms: report.elapsedMs })}</p>
        {!!report.requestOrigins?.length && <p>{t('tools.quota.reportOrigins', { origins: report.requestOrigins.join(t('tools.quota.errorSeparator')) })}</p>}
        {report.result && <UsageMetrics result={report.result} program={draft.config.program} />}
        <details>
          <summary>{t('tools.quota.reportPreview')}</summary>
          <pre>{report.preview || t('tools.quota.reportEmpty')}</pre>
        </details>
      </section>}
    </fieldset>
  </GuideDialog>;
}
