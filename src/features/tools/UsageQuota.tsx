import { uiAdapterFor } from '../../adapters';
import { usageMetricLabel } from '../../adapters/providers';
import { Icon } from '../../components/Icon';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { native, nativeAvailable } from '../../lib/native';
import { BoundedCache } from '../../lib/boundedCache';
import type { AuthAccount } from '../../types/accounts';
import type { CredentialDraft, DraftTestReport, QueryConfig, UsageCache, UsageMetric, UsagePreset, UsageQuery, UsageQueryDraft, UsageResult, UsageSample } from '../../types/usage';
import { GuideDialog } from '../../components/GuideDialog';
import { CodeEditor } from '../../components/CodeEditor';
import { usageAmounts, usageLevel, usagePercent, usageReading, usageReset, usageResetShort, usageUnit, usageWindow } from './usageDisplay';
import { BurnDown, depletionBeforeReset } from './UsageBurnDown';
import { QuotaBar } from './QuotaBar';
import { saveShortcutHint } from '../../lib/shortcut';
import i18n from '../../i18n';
import { useTranslation } from 'react-i18next';
import styles from './UsageQuota.module.css';
import { Button, IconButton } from '../../components/ui';

function message(e: unknown): string { return e && typeof e === 'object' && 'message' in e ? String(e.message) : i18n.t('tools.quota.unavailable'); }
const dateLocale = () => i18n.language === 'en' ? 'en-US' : 'zh-CN';
const date = (value: string) => new Date(value).toLocaleString(dateLocale());
/** Time only for a reading of today, otherwise with its day, so an old reading never looks recent. */
const shortDate = (value: string, now: number) => {
  const time = new Date(value);
  return time.toLocaleString(dateLocale(), { ...(time.toDateString() === new Date(now).toDateString() ? {} : { month: 'numeric', day: 'numeric' }), hour: '2-digit', minute: '2-digit' });
};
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
export function useUsageQuota(active: boolean) {
  const [known] = useState(readKnown);
  const [ready, setReady] = useState(false);
  const [queries, setQueries] = useState<UsageQuery[]>([]);
  const [cache, setCache] = useState<UsageCache[]>([]);
  const [presets, setPresets] = useState<UsagePreset[]>([]);
  const [samples, setSamples] = useState<Record<string, UsageSample[]>>({});
  const [error, setError] = useState('');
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
          const history = await Promise.all((q ?? []).map(async query => {
            const reading = readings.get(query.id);
            const version = JSON.stringify([query.generation, reading?.success?.measuredAt, reading?.success?.attemptedAt]);
            if (!refreshHistory && sampleVersions.current.get(query.id) === version) return { id: query.id, version, samples: null };
            try { return { id: query.id, version, samples: await native.listUsageSamples(query.id) ?? [] }; }
            catch { return { id: query.id, version, samples: null }; }
          }));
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
          const versions = new Map<string, string>();
          for (const entry of history) {
            const version = entry.samples !== null ? entry.version : sampleVersions.current.get(entry.id);
            if (version !== undefined) versions.set(entry.id, version);
          }
          sampleVersions.current = versions;
          setSamples(previous => {
            const next: Record<string, UsageSample[]> = {};
            for (const entry of history) next[entry.id] = entry.samples ?? previous[entry.id] ?? [];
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
  return { queries, cache, presets, samples, error, reload, ensureProfile, expects };
}
type QuotaState = ReturnType<typeof useUsageQuota>;
/** The queries shown with one configuration; a built-in one follows the saved version of it. */
export function profileQueries(state: QuotaState, profileId: string, profileVersion: number): UsageQuery[] {
  return state.queries.filter(q => q.config.identity.profileId === profileId && (q.config.program.kind !== 'profile_builtin' || q.config.program.profileVersion === profileVersion));
}
export const queryLabel = (query: UsageQuery) => query.config.program.kind === 'profile_builtin' ? i18n.t('tools.quota.official') : query.config.label;
/** The single renderer for a quota metric. The row summary, the expanded details and the editor's
 *  test report share one layout: the name with what is left and used, one progress bar, then the
 *  reset time. `detail` adds the exact values, window, expiry and trend; the summary keeps only the
 *  warning that the quota runs out before it resets. */
function QuotaMetric({ metric, label, now, samples, detail = false, sharedExpiry = false, outdated }: { metric: UsageMetric; label: string; now: number; samples?: UsageSample[]; detail?: boolean; /** The expiry is said once for all cards. */ sharedExpiry?: boolean; outdated?: ReactNode }) {
  const { t } = useTranslation();
  const { left, used } = usageReading(metric, !detail);
  const expiryText = metric.expiresAt ? t('tools.quota.expiresAt', { time: date(metric.expiresAt) }) : metric.neverExpires && !metric.unlimited ? t('tools.quota.neverExpires') : '';
  const resetText = metric.unlimited ? '' : usageReset(metric, now);
  const windowText = [usageWindow(metric), usageReset(metric, now)].filter(Boolean).join(' · ');
  const depletion = !detail && samples ? depletionBeforeReset(metric, samples, now) : null;
  const level = usageLevel(metric);
  const amounts = usageAmounts(metric);
  // On a row a quota is one line. Its end says the one thing that matters most: a warning, that the reading
  // is old, or when it resets. The tooltip has all of them.
  if (!detail) return <div className={styles.metricLine} data-quota-metric={metric.id} data-level={level} title={[label, left, used, resetText].filter(Boolean).join(' · ')}>
    <QuotaBar inline label={label} percent={usagePercent(metric)} left={left} used={used} level={level} unlimited={metric.unlimited} ariaLabel={t('tools.quota.percentAria', { label })}
      note={outdated || depletion ? <>{outdated && <span className={styles.outdated} data-short={level !== 'normal' || !!depletion || undefined}>{outdated}</span>}{depletion && <span className={styles.depletion} data-quota-depletion><Icon name="alert" size={12} /><span>{t('tools.burnDown.beforeReset', { duration: depletion })}</span></span>}</> : level === 'normal' && resetText ? <span className={styles.reset} title={`${usageResetShort(metric, now)} · ${resetText}`}>{usageResetShort(metric, now)}</span> : undefined} />
  </div>;
  return <div className={styles.summaryMetric} title={t(`tools.quota.subject.${metric.subject}`) + t('tools.quota.unitSuffix', { unit: usageUnit(metric) })} data-quota-metric={metric.id} data-detail data-level={level}>
    <QuotaBar stacked label={label} percent={usagePercent(metric)} left={left} used={usageReading(metric, true).used} level={level} unlimited={metric.unlimited} ariaLabel={t('tools.quota.percentAria', { label })} />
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
  async function refresh(q: UsageQuery, cancel = false) {
    try { setError(''); await (cancel ? native.cancelUsageRefresh(q.id) : native.refreshUsageQuery(q.id)); await state.reload(); } catch (e) { setError(message(e)); }
  }
  const section = useRef<HTMLElement>(null);
  const expected = !queries.length && state.expects(profileId);
  const readings = queries.map(q => state.cache.find(c => c.queryId === q.id && c.generation === q.generation));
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
  return <section ref={section} lang={i18n.language} style={arriving && room ? { minHeight: room } : undefined} className={styles.quota} aria-label={t('tools.quota.label')} data-empty={queries.length === 0 && !state.expects(profileId)}>
    {expected && <div className={styles.expected} style={room ? { height: 0 } : undefined} aria-hidden="true" />}
    {!nativeAvailable && queries.length > 0 && <small>{t('tools.quota.nativeUnavailable')}</small>}
    {(error || state.error) && <p role="alert" className={styles.error}>{error || state.error}</p>}
    {queries.map(q => {
      const cache = state.cache.find(c => c.queryId === q.id && c.generation === q.generation);
      const now = Date.now();
      const snapshot = cache?.success;
      // Age alone makes a reading outdated. A refresh that really failed says so with its own reason below.
      const stale = !!snapshot?.measuredAt && now - Date.parse(snapshot.measuredAt) > Math.max(300, q.config.refreshIntervalSeconds * 2) * 1000;
      const cooldown = Math.max(0, (cache?.nextAllowedAt ?? 0) - Math.floor(now / 1000));
      const metrics = snapshot?.result.metrics ?? [];
      const primary = [...metrics.filter(metric => metric.subject !== 'extra'), ...metrics.filter(metric => metric.subject === 'extra')].slice(0, 3);
      const label = queryLabel(q);
      const more = metrics.length - primary.length;
      return <div className={styles.query} data-stale={stale || !snapshot || undefined} data-refreshing={cache?.refreshing || undefined} data-unread={!snapshot || undefined} data-named={queries.length > 1 || !snapshot || undefined} key={q.id}>
        {/* The readings open their own details, so there is one place to press and no second row of buttons. */}
        <details className={styles.quotaDetails} onToggle={event => { const open = event.currentTarget.open; setExpanded(previous => { const next = new Set(previous); if (open) next.add(q.id); else next.delete(q.id); return next; }); }}>
          <summary data-quota-summary title={[label, t('tools.quota.detail'), snapshot?.measuredAt && t(stale ? 'tools.quota.updatedExpired' : 'tools.quota.updatedAt', { time: shortDate(snapshot.measuredAt, now) })].filter(Boolean).join(' · ')}>
            {/* The plan is named where a configuration has several; one plan is named by its lines, and by the tooltip. */}
            <span className={styles.queryName} data-implied={queries.length < 2 && !!snapshot || undefined} title={label}><span>{label}</span>{expanded.has(q.id) && <Icon name="chevronUp" size={12} className={styles.collapseIcon} />}</span>
            <span className="sr-only">{t('tools.quota.detail')}</span>
            {snapshot ? <div className={styles.lines}>{primary.map((metric, index) => <QuotaMetric key={metric.id} metric={metric} outdated={index ? undefined : !q.config.enabled ? <span className={styles.updated}>{t('tools.quota.disabled')}</span> : stale && <span className={styles.updated} title={t('tools.quota.updatedExpired', { time: date(snapshot.measuredAt!) })}><Icon name="clock" size={12} /><span>{t('tools.quota.expired')}</span></span>} label={usageMetricLabel(q.config.program, metric)} now={now} samples={state.samples[q.id] ?? []} />)}{more > 0 && <span className={styles.more}><span>{t('tools.quota.more', { count: more })}</span><Icon name="chevronDown" size={12} /></span>}</div> : <small className={styles.noReading} data-awaited={!cache?.errors.length && !cache?.authPaused && q.config.enabled || undefined}>{cache?.refreshing ? t('tools.quota.querying') : !q.config.enabled ? t('tools.quota.enableFirst') : t('tools.quota.noData')}</small>}
          </summary>
          {snapshot && expanded.has(q.id) && <UsageMetrics expiryShown result={snapshot.result} now={now} program={q.config.program} samples={state.samples[q.id] ?? []} />}
          <div className={styles.metadata}>{q.config.program.kind === 'profile_builtin' && <small className={styles.linked}>{t('tools.quota.linked')}</small>}<small>{!q.config.enabled ? t('tools.quota.disabled') : q.config.refreshIntervalSeconds ? t('tools.quota.autoRefresh', { minutes: q.config.refreshIntervalSeconds / 60 }) : t('tools.quota.manual')}</small>{snapshot?.measuredAt && <small>{t('tools.quota.lastSuccess', { time: date(snapshot.measuredAt) })}</small>}{cache?.attemptedAt && cache.errors.length > 0 && <small>{t('tools.quota.lastAttempt', { time: date(cache.attemptedAt) })}</small>}{snapshot && expiryOfAll(snapshot.result) && <small>{t('tools.quota.expiresAt', { time: date(expiryOfAll(snapshot.result)!) })}</small>}<small title={snapshot?.source}>{t('tools.quota.source', { site: q.config.site.replace(/^https:\/\//, '') })}</small></div>
        </details>
        <div className={styles.refreshActions}>{cache?.refreshing ? <span className={styles.refreshing} role="status">{t('tools.quota.refreshing')}</span> : <IconButton size="sm" className={styles.refresh} aria-label={cooldown > 0 ? t('tools.quota.cooldown', { seconds: cooldown }) : t('tools.quota.refresh')} title={cooldown > 0 ? t('tools.quota.cooldown', { seconds: cooldown }) : t('tools.quota.refresh')} onClick={() => void refresh(q)} disabled={!q.config.enabled || cooldown > 0} icon={<Icon name="refresh" size={14} />} />}{cache?.refreshing && <Button variant="ghost" size="sm" onClick={() => void refresh(q, true)}>{t('tools.quota.stop')}</Button>}</div>
        {cache?.authPaused && <p className={styles.error}>{t('tools.quota.authPaused')}</p>}
        {!!cache?.errors.length && <p role="alert" className={styles.error}>{cache.errors.map(e => e.message).join(t('tools.quota.errorSeparator'))}</p>}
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
  const [draft, setDraft] = useState<UsageQueryDraft>(() => query ? fromQuery(query) : presets[0] ? fromPreset(presets[0], profileId) : empty(profileId));
  const [presetId, setPresetId] = useState(query ? '' : presets[0]?.id ?? 'custom');
  const [accounts, setAccounts] = useState<AuthAccount[]>([]);
  const official = draft.config.program.kind === 'official' ? draft.config.program : null;
  const profileLinked = draft.config.program.kind === 'profile_builtin';
  const officialUi = official ? uiAdapterFor(official.tool).officialUsage : null;
  useEffect(() => { let live = true; if (official) void native.listAccounts().then(items => { if (live) setAccounts(items ?? []); }).catch(() => { if (live) setError(t('tools.quota.accountsFailed')); }); return () => { live = false; }; }, [official?.tool]);
  const [parameters, setParameters] = useState(() => JSON.stringify(draft.config.parameters, null, 2));
  const [error, setError] = useState('');
  const [report, setReport] = useState<DraftTestReport | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const revision = useRef(0);
  const mounted = useRef(true);
  const execution = useRef<string | null>(null);
  const preset = presets.find(p => p.id === presetId);
  const invalidate = () => {
    revision.current++; setReport(null); setTesting(false);
    if (execution.current) void native.cancelUsageTest(execution.current).catch(() => {});
    execution.current = null;
  };
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; revision.current++; if (execution.current) void native.cancelUsageTest(execution.current).catch(() => {}); }; }, []);
  function edit(next: UsageQueryDraft) { invalidate(); setError(''); setDraft(next); }
  function config(next: Partial<QueryConfig>) { edit({ ...draft, config: { ...draft.config, ...next } }); }
  function credential(index: number, next: Partial<CredentialDraft>) { edit({ ...draft, credentials: draft.credentials.map((c, i) => i === index ? { ...c, ...next } : c) }); }
  function materialize(): UsageQueryDraft {
    const parsed: unknown = JSON.parse(parameters);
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
  async function save() {
    invalidate(); setError('');
    try { const current = materialize(); setSaving(true); await native.saveUsageQuery(current); if (mounted.current) onSaved(); }
    catch (e) { if (mounted.current) setError(message(e)); }
    finally { if (mounted.current) setSaving(false); }
  }
  async function remove() {
    if (!query) return;
    invalidate(); setSaving(true); setError('');
    try { await native.deleteUsageQuery(query.id, query.version); if (mounted.current) onSaved(); }
    catch (e) { if (mounted.current) setError(message(e)); }
    finally { if (mounted.current) setSaving(false); }
  }
  async function copyScript() {
    const rev = revision.current;
    try { const source = await native.usageBuiltinScript(materialize().config); if (mounted.current && rev === revision.current) config({ program: { kind: 'javascript', source } }); }
    catch (e) { if (mounted.current && rev === revision.current) setError(message(e)); }
  }
  const line = report?.error?.scriptLine;
  return <GuideDialog open title={t('tools.quota.editorTitle')} hint={t('tools.quota.editorHint')} onClose={() => { if (!saving) { invalidate(); onClose(); } }}>
    <fieldset className={styles.editor} disabled={saving || !nativeAvailable}>
      <label>{t('tools.quota.preset')}<select aria-label={t('tools.quota.preset')} value={presetId} onChange={e => {
        const id = e.target.value; const p = presets.find(p => p.id === id); const next = p ? fromPreset(p, profileId) : empty(profileId);
        edit({ ...next, id: draft.id, expectedVersion: draft.expectedVersion }); setParameters(JSON.stringify(next.config.parameters, null, 2)); setPresetId(id);
      }}><option value="">{t('tools.quota.presetSaved')}</option>{presets.filter(p => p.config.program.kind !== 'official' || !toolId || p.config.program.tool === toolId).map(p => <option key={p.id} value={p.id}>{p.label}</option>)}<option value="custom">{t('tools.quota.presetCustom')}</option></select></label>
      {preset && !official && <p>{preset.description}</p>}
      {profileLinked && <p>{t('tools.quota.linkedNote')}</p>}
      <label>{t('tools.quota.queryName')}<input aria-label={t('tools.quota.queryName')} value={draft.config.label} onChange={e => config({ label: e.target.value })} /></label>
      {official && <><p>{presets.find(p => p.config.program.kind === 'official' && p.config.program.tool === official.tool)?.description}</p>{officialUi?.accountRequired && <label>{t('tools.quota.officialAccount')}<select aria-label={t('tools.quota.officialAccount')} value={draft.config.identity.accountId && draft.config.identity.contextId ? `${draft.config.identity.accountId}:${draft.config.identity.contextId}` : ''} onChange={e => { const account = accounts.find(a => `${a.id}:${a.context?.id}` === e.target.value); config({ identity: { ...draft.config.identity, accountId: account?.id ?? null, contextId: account?.context?.id ?? null } }); }}><option value="">{t('tools.quota.officialAccountPlaceholder')}</option>{draft.config.identity.accountId && !accounts.some(a => a.id === draft.config.identity.accountId && a.context?.id === draft.config.identity.contextId && a.id === profileAccountId && a.state === 'signed_in') && <option value={`${draft.config.identity.accountId}:${draft.config.identity.contextId}`} disabled>{t('tools.quota.bindingLost')}</option>}{accounts.filter(a => a.toolId === official.tool && a.context && a.state === 'signed_in' && !a.pendingLogin && a.id === profileAccountId).map(a => <option key={a.id} value={`${a.id}:${a.context!.id}`}>{a.label}{a.identity?.email ? ` · ${a.identity.email}` : ''}</option>)}</select><small>{t('tools.quota.accountHint')}</small></label>}</>}
      {!official && !profileLinked && <label>{t('tools.quota.site')}<input aria-label={t('tools.quota.siteAria')} value={draft.config.site} onChange={e => {
        const previous = draft.config.site, site = e.target.value;
        const next = { ...draft, config: { ...draft.config, site, targets: draft.config.targets.map(t => t.origin === previous ? { ...t, origin: site } : t) }, credentials: draft.credentials.map(c => ({ ...c, allowedOrigins: c.allowedOrigins.map(o => o === previous ? site : o) })) };
        try { const p = JSON.parse(parameters); if (p.site === previous) setParameters(JSON.stringify({ ...p, site }, null, 2)); } catch { /* Preserve invalid draft text. */ }
        edit(next);
      }} /></label>}
      <label className={styles.check}><input type="checkbox" checked={draft.config.enabled} onChange={e => config({ enabled: e.target.checked })} />{t('tools.quota.enableQuery')}</label>
      <label>{t('tools.quota.autoRefreshLabel')}<select aria-label={t('tools.quota.autoRefreshLabel')} disabled={!!official && !officialUi?.automaticRefresh} value={draft.config.refreshIntervalSeconds} onChange={e => config({ refreshIntervalSeconds: Number(e.target.value) })}><option value={0}>{t('tools.quota.refreshOff')}</option>{[60, 300, 900, 1800, 3600, ...(draft.config.refreshIntervalSeconds && ![60, 300, 900, 1800, 3600].includes(draft.config.refreshIntervalSeconds) ? [draft.config.refreshIntervalSeconds] : [])].map(n => <option key={n} value={n}>{t('tools.quota.refreshEvery', { minutes: n / 60 })}</option>)}</select></label>
      {!official && !profileLinked && <>
      {draft.config.program.kind === 'builtin' ? <Button size="sm" onClick={() => void copyScript()}>{t('tools.quota.copyScript')}</Button> : draft.config.program.kind === 'javascript' ? <><label>JavaScript · async query(ctx)</label><CodeEditor format="javascript" label={t('tools.quota.scriptEditorLabel')} value={draft.config.program.source} onChange={source => config({ program: { kind: 'javascript', source } })} readOnly={saving} errorLine={line} /><small>{t('tools.quota.scriptHint')}</small></> : null}
      <details><summary>{t('tools.quota.targetsSummary')}</summary>
        {draft.config.targets.map((target, i) => <div className={styles.target} key={i}><label>{t('tools.quota.targetOrigin')}<input aria-label={t('tools.quota.targetAria', { index: i + 1 })} value={target.origin} onChange={e => config({ targets: draft.config.targets.map((t, j) => i === j ? { ...t, origin: e.target.value } : t) })} /></label><label className={styles.check}><input type="checkbox" checked={target.allowPrivateNetwork} onChange={e => config({ targets: draft.config.targets.map((t, j) => i === j ? { ...t, allowPrivateNetwork: e.target.checked } : t) })} />{t('tools.quota.targetPrivate')}</label><Button size="sm" onClick={() => config({ targets: draft.config.targets.filter((_, j) => j !== i) })}>{t('tools.quota.targetRemove')}</Button></div>)}
        <Button size="sm" onClick={() => config({ targets: [...draft.config.targets, { origin: '', allowPrivateNetwork: false }] })}>{t('tools.quota.targetAdd')}</Button>
        <label>{t('tools.quota.subjectLabel')}<select value={draft.config.identity.subject} onChange={e => config({ identity: { ...draft.config.identity, subject: e.target.value as QueryConfig['identity']['subject'] } })}><option value="account">{t('tools.quota.subject.account')}</option><option value="plan">{t('tools.quota.subject.plan')}</option><option value="key">{t('tools.quota.subject.key')}</option><option value="extra">{t('tools.quota.subject.extra')}</option></select></label>
        <label>{t('tools.quota.subjectId')}<input value={draft.config.identity.subjectId ?? ''} onChange={e => config({ identity: { ...draft.config.identity, subjectId: e.target.value || null } })} /></label>
      </details>
      <section aria-label={t('tools.quota.credentials')}><h3>{t('tools.quota.credentials')}</h3>{draft.credentials.map((c, i) => <div className={styles.credential} key={i}>
        <label>{t('tools.quota.credentialName')}<input aria-label={t('tools.quota.credentialNameAria', { index: i + 1 })} value={c.name} onChange={e => credential(i, { name: e.target.value })} /></label>
        <small>{preset?.credentials.find(p => p.name === c.name)?.instructions}</small>
        <label>{c.value.kind === 'keep' ? t('tools.quota.credentialKeep') : t('tools.quota.credentialValue')}<input type="password" autoComplete="new-password" aria-label={t('tools.quota.credentialValueAria', { index: i + 1 })} value={c.value.kind === 'replace' ? c.value.secret : ''} onChange={e => credential(i, { value: e.target.value === '' && query?.credentials.some(saved => saved.name === c.name) ? { kind: 'keep' } : { kind: 'replace', secret: e.target.value } })} /></label>
        <label>{t('tools.quota.credentialOrigins')}<textarea aria-label={t('tools.quota.credentialOriginsAria', { index: i + 1 })} value={c.allowedOrigins.join('\n')} onChange={e => credential(i, { allowedOrigins: e.target.value.split('\n') })} /></label>
        <Button size="sm" onClick={() => edit({ ...draft, credentials: draft.credentials.filter((_, j) => j !== i) })}>{t('tools.quota.credentialRemove')}</Button>
      </div>)}<Button size="sm" onClick={() => edit({ ...draft, credentials: [...draft.credentials, { name: `token_${draft.credentials.length + 1}`, allowedOrigins: [], value: { kind: 'replace', secret: '' } }] })}>{t('tools.quota.credentialAdd')}</Button></section>
      <label>{t('tools.quota.parameters')}</label><CodeEditor format="json" label={t('tools.quota.parametersEditorLabel')} value={parameters} onChange={v => { invalidate(); setParameters(v); }} readOnly={saving} compact />

      </>}
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {report && <section aria-label={t('tools.quota.reportLabel')}><p>{t('tools.quota.reportMeta', { stage: report.stage, ms: report.elapsedMs })}</p>{!!report.requestOrigins?.length && <p>{t('tools.quota.reportOrigins', { origins: report.requestOrigins.join('、') })}</p>}{report.error && <p role="alert" className={styles.error}>{report.error.message}{line ? t('tools.quota.reportLine', { line }) : ''}</p>}{report.result && <UsageMetrics result={report.result} program={draft.config.program} />}<details><summary>{t('tools.quota.reportPreview')}</summary><pre>{report.preview || t('tools.quota.reportEmpty')}</pre></details></section>}
      <div className={`${styles.actions} ${styles.editorActions}`}><Button disabled={testing} onClick={() => void test()}>{testing ? t('tools.quota.testing') : t('tools.quota.test')}</Button>{testing && <Button onClick={invalidate}>{t('tools.quota.cancelTest')}</Button>}<Button variant="primary" data-dialog-save title={saveShortcutHint()} onClick={() => void save()}>{t('tools.quota.save')}</Button>{query && <Button variant="danger" onClick={() => void remove()}>{t('tools.quota.delete')}</Button>}</div>
    </fieldset>
  </GuideDialog>;
}
