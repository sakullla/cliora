import { StatusBanner } from '../../components/StatusBanner';
import { useRemoteReads, RemoteReadStatus } from '../../lib/remoteReads';
import { NativeUsageSummary } from './NativeUsageSummary';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { writeClipboard } from '../../lib/clipboard';
import { useTranslation } from 'react-i18next';
import { open, save } from '@tauri-apps/plugin-dialog';
import { native as localNative, nativeAvailable, onLaunchSettingsChange } from '../../lib/native';
import type { AdapterDescriptor } from '../../types/native';
import type { Project } from '../../types/launch';
import type { HistoryDetail, HistoryFilter, HistoryPrice, HistorySession, RemoteHistorySnapshot, ScanStatus } from '../../types/history';
import { displayPath } from '../../lib/paths';
import { FilterSelect } from '../../components/FilterSelect';
import { SearchField } from '../../components/SearchField';
import { ToastStack } from '../../components/Toast';
import { useToastContext, useToasts } from '../../lib/toast';
import { ToolIcon, toolOptions } from '../../components/ToolIcon';
import { Icon } from '../../components/Icon';
import { EmptyState } from '../../components/EmptyState';
import { searchShortcutHint } from '../../lib/shortcut';
import { extractRemoteAgentFailure, formatFailure } from '../../lib/feedback';
import { RemoteAgentRecovery, RemoteRevalidatingNotice } from '../remote/RemoteAgentRecovery';
import { canResumeRemoteAsConversation, failedInWorkbench, historyConversationRequest, workbenchSessionId, type WorkbenchFailure } from '../sessions/workbenchLaunch';
import { UsageDashboard, type UsageNotify } from './UsageDashboard';
import { SessionReader } from './SessionReader';
import { childTitle, childTrail } from './SessionAssociation';
import { DateRangeFilter, type RangeKey } from './DateRangeFilter';
import { useDisclosure } from './useDisclosure';
import { ReadingContexts, capturePosition, readingKey, restorePosition, type ReadingSettings } from './readingContext';
import { navigateChoices } from '../../lib/choiceNavigation';
import { Badge, Button, FilterChip } from '../../components/ui';
import i18n from '../../i18n';
import styles from './RecordsPage.module.css';

const copiedCommandText = () => i18n.t('records.page.copiedCommand');

const dateLocale = () => i18n.language === 'en' ? 'en-US' : 'zh-CN';
const day = (ms: number | null) => ms === null ? i18n.t('records.format.timeUnknown') : new Date(ms).toLocaleString(dateLocale());
const timeOfDay = (date: Date) => date.toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' });
const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
function compactDay(ms: number | null) {
  if (ms === null) return i18n.t('records.format.timeUnknown');
  const date = new Date(ms);
  const now = new Date();
  const daysAgo = Math.round((startOfDay(now) - startOfDay(date)) / 86400000);
  if (daysAgo <= 0) return timeOfDay(date);
  if (daysAgo === 1) return i18n.t('records.format.yesterday', { time: timeOfDay(date) });
  if (date.getFullYear() === now.getFullYear()) return i18n.t('records.format.dayOfYear', { month: date.getMonth() + 1, day: date.getDate() });
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}
type SessionGroup = 'favorite' | 'today' | 'yesterday' | 'week' | 'earlier' | 'unknown';
const groupLabel = (group: SessionGroup) => i18n.t(`records.page.group.${group}`);
function groupOf(ms: number | null): SessionGroup {
  if (ms === null) return 'unknown';
  const daysAgo = Math.round((startOfDay(new Date()) - startOfDay(new Date(ms))) / 86400000);
  if (daysAgo <= 0) return 'today';
  if (daysAgo === 1) return 'yesterday';
  if (daysAgo < 7) return 'week';
  return 'earlier';
}
function rowTime(ms: number | null) {
  if (ms === null) return i18n.t('records.format.timeUnknown');
  const group = groupOf(ms);
  if (group === 'today') return timeOfDay(new Date(ms));
  if (group === 'yesterday') return i18n.t('records.format.yesterday', { time: timeOfDay(new Date(ms)) });
  return compactDay(ms);
}
const recordNext = () => i18n.t('records.page.next');

function rangePresets(): Array<{ id: RangeKey; label: string }> {
  return [
    { id: 'all', label: i18n.t('records.page.preset.all') },
    { id: 'today', label: i18n.t('records.page.preset.today') },
    { id: 'yesterday', label: i18n.t('records.page.preset.yesterday') },
    { id: '7', label: i18n.t('records.page.preset.week') },
    { id: '30', label: i18n.t('records.page.preset.month30') },
    { id: 'month', label: i18n.t('records.page.preset.month') },
    { id: 'custom', label: i18n.t('records.page.preset.custom') },
  ];
}
const isoDay = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const shiftDays = (date: Date, days: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
function rangeDates(key: RangeKey, customFrom: string, customTo: string, today = new Date()) {
  const current = isoDay(today);
  if (key === 'today') return { from: current, to: current };
  if (key === 'yesterday') { const day = isoDay(shiftDays(today, -1)); return { from: day, to: day }; }
  if (key === '7') return { from: isoDay(shiftDays(today, -6)), to: current };
  if (key === '30') return { from: isoDay(shiftDays(today, -29)), to: current };
  if (key === 'month') return { from: isoDay(new Date(today.getFullYear(), today.getMonth(), 1)), to: current };
  if (key === 'custom') return customFrom && customTo && customFrom > customTo ? { from: customTo, to: customFrom } : { from: customFrom, to: customTo };
  return { from: '', to: '' };
}
const dayLabel = (iso: string) => { const [year, month, day] = iso.split('-').map(Number); return new Date(year, (month || 1) - 1, day || 1).toLocaleDateString(dateLocale(), { year: 'numeric', month: 'long', day: 'numeric' }); };
/** A query without user-facing filters; its result count is the "total" shown next to filtered hits. */
const unfilteredQuery = (current: HistoryFilter) => !current.search && !current.favoriteOnly && !current.toolId && !current.model && !current.projectId && current.fromMs === null && current.toMs === null;
function rangeCaption(from: string, to: string) {
  if (!from && !to) return '';
  if (from && to && from === to) return dayLabel(from);
  if (from && to) return `${dayLabel(from)} – ${dayLabel(to)}`;
  if (from) return i18n.t('records.page.captionFrom', { date: dayLabel(from) });
  return i18n.t('records.page.captionTo', { date: dayLabel(to) });
}
export function RecordsPage({ active, remoteTargetId = 'local', tools, tabIntent = null, onOpenProjects, onOpenConnections, onWorkbenchSession, onWorkbenchFailure }: { active: boolean; remoteTargetId?: string; tools: AdapterDescriptor[]; tabIntent?: { tab: 'sessions' | 'usage'; sessionId?: string; token: number } | null; onOpenProjects: () => void; onOpenConnections?: (toolId?: string) => void; onWorkbenchSession?: (sessionId: string) => void; onWorkbenchFailure?: (failure: WorkbenchFailure) => void }) {
  const { t } = useTranslation();
  const remoteReads = useRemoteReads(remoteTargetId, '', active);
  const native = remoteReads.native;
  const [tab, setTab] = useState<'sessions' | 'usage'>('sessions');
  const handledTabIntent = useRef<number | null>(null);
  useEffect(() => {
    if (!active || !tabIntent || handledTabIntent.current === tabIntent.token) return;
    handledTabIntent.current = tabIntent.token;
    if (tabIntent.tab === 'usage' && remoteTargetId !== 'local') return;
    if (tabIntent.sessionId) {
      openSession(tabIntent.sessionId);
      return;
    }
    setTab(tabIntent.tab);
  }, [active, tabIntent?.tab, tabIntent?.sessionId, tabIntent?.token, remoteTargetId]);
  // Find, reading options and place per conversation. The page owns them so a hidden page
  // can release the transcript and still return the reader to where it was.
  const readingContexts = useRef(new ReadingContexts());
  const activeRef = useRef(active); activeRef.current = active;
  const tabRef = useRef(tab); tabRef.current = tab;
  const [search, setSearch] = useState('');
  const [toolId, setToolId] = useState('');
  const [model, setModel] = useState('');
  const [projectId, setProjectId] = useState('');
  const [rangeKey, setRangeKey] = useState<RangeKey>('all');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [sort, setSort] = useState('recent');
  const [visibleSessionCount, setVisibleSessionCount] = useState(80);
  const [detailError, setDetailError] = useState('');
  const [detailRetry, setDetailRetry] = useState(0);
  const [listError, setListError] = useState(false);
  const [remoteAgentError, setRemoteAgentError] = useState<unknown>(null);
  const remotePartial = useRef(false);
  const remoteSnapshot = useRef<RemoteHistorySnapshot | null>(null);
  const [remoteCancelled, setRemoteCancelled] = useState(false);
  const [remoteSlow, setRemoteSlow] = useState(false);
  const [sourceFailures, setSourceFailures] = useState<{ toolId: string; message: string }[]>([]);
  const listController = useRef<AbortController | null>(null);
  useEffect(() => () => { listController.current?.abort(); request.current++; }, [active, remoteTargetId]);
  const [favoriteBusy, setFavoriteBusy] = useState(false);
  const [sessions, setSessions] = useState<HistorySession[]>([]);
  const [unfilteredTotal, setUnfilteredTotal] = useState(0);
  const sessionTotal = useRef(0); sessionTotal.current = sessions.length;
  const sentinelObserver = useRef<IntersectionObserver | null>(null);
  const observeSentinel = useCallback((node: HTMLDivElement | null) => {
    sentinelObserver.current?.disconnect();
    sentinelObserver.current = null;
    if (!node) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setVisibleSessionCount((count) => Math.min(sessionTotal.current, count + 80));
    }, { rootMargin: '400px' });
    observer.observe(node);
    sentinelObserver.current = observer;
  }, []);
  useEffect(() => () => sentinelObserver.current?.disconnect(), []);
  const [projects, setProjects] = useState<Project[]>([]);
  const [scans, setScans] = useState<ScanStatus[]>([]);
  const [detail, setDetail] = useState<HistoryDetail | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [childPath, setChildPath] = useState<string[]>([]);
  const [mobileDetail, setMobileDetail] = useState(false);
  const pendingSession = useRef<string | null>(null);
  const [prices, setPrices] = useState<HistoryPrice[]>([]);
  const [modelCatalog, setModelCatalog] = useState<string[]>([]);
  const [scanVersion, setScanVersion] = useState(0);
  const [lastScanAt, setLastScanAt] = useState<number | null>(null);
  const [scanMode, setScanMode] = useState<'manual' | 'auto'>('manual');
  const [mode, setMode] = useState<'normal' | 'yolo'>('normal');
  const [resumeCommand, setResumeCommand] = useState<{ key: string; text: string } | null>(null);
  const [resumeError, setResumeError] = useState<{ key: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // Resume follows the terminal chosen in Settings; the button names that place instead of
  // always promising an external terminal. Unknown settings keep the external wording.
  const [resumeTarget, setResumeTarget] = useState<'workbench' | 'external'>('external');
  // Resuming starts from the CLI default mode, like 恢复指定会话 on the home page.
  const [defaultMode, setDefaultMode] = useState<'normal' | 'yolo'>('normal');
  // The stored interaction: with conversations preferred, a resume the CLI's ACP entry can
  // load continues as a conversation instead of a terminal.
  const [interactionPreference, setInteractionPreference] = useState<{ interaction?: 'terminal' | 'acp'; interactionError?: string | null } | null>(null);
  useEffect(() => {
    if (!active || !nativeAvailable) return;
    let live = true;
    const apply = (settings: { selected: string; cliMode?: 'normal' | 'yolo'; interaction?: 'terminal' | 'acp'; interactionError?: string | null }) => { if (live) { setResumeTarget(settings.selected === 'workbench' ? 'workbench' : 'external'); setDefaultMode(settings.cliMode === 'yolo' ? 'yolo' : 'normal'); setInteractionPreference({ interaction: settings.interaction, interactionError: settings.interactionError ?? null }); } };
    void localNative.getLaunchSettings().then(apply).catch(() => {});
    const off = onLaunchSettingsChange(apply);
    return () => { live = false; off(); };
  }, [active, remoteTargetId]);
  const [scanning, setScanning] = useState(false);
  const [backgroundScanning, setBackgroundScanning] = useState(false);
  const [filterLoading, setFilterLoading] = useState(false);
  useEffect(() => {
    setRemoteSlow(false);
    if (!filterLoading || remoteTargetId === 'local') return;
    const timer = window.setTimeout(() => setRemoteSlow(true), 5000);
    return () => window.clearTimeout(timer);
  }, [filterLoading, remoteTargetId]);
  const [initialListSettled, setInitialListSettled] = useState(false);
  const [scanMetadataReady, setScanMetadataReady] = useState(false);
  const [scanProgress, setScanProgress] = useState<{ running: boolean; toolId: string; completedSources: number; totalSources: number } | null>(null);
  const scanRequest = useRef(0);
  const scanningRef = useRef(false);
  const backgroundScanningRef = useRef(false);
  const lastScan = useRef(0);
  const sharedToasts = useToastContext();
  const localToasts = useToasts();
  const toasts = sharedToasts ?? localToasts;
  const [copyFlash, setCopyFlash] = useState(0);
  const [cwdCopied, setCwdCopied] = useState(0);
  const [nativeIdCopied, setNativeIdCopied] = useState(0);
  const [directoryOverride, setDirectoryOverride] = useState<{ sessionId: string; path: string } | null>(null);
  const [recoveryAction, setRecoveryAction] = useState<'' | 'pick' | 'recreate'>('');
  const [recoveryError, setRecoveryError] = useState<{ sessionId: string; text: string } | null>(null);
  useEffect(() => {
    if (!copyFlash) return;
    const timer = window.setTimeout(() => setCopyFlash(0), 1800);
    return () => window.clearTimeout(timer);
  }, [copyFlash]);
  useEffect(() => {
    if (!cwdCopied) return;
    const timer = window.setTimeout(() => setCwdCopied(0), 1800);
    return () => window.clearTimeout(timer);
  }, [cwdCopied]);
  useEffect(() => {
    if (!nativeIdCopied) return;
    const timer = window.setTimeout(() => setNativeIdCopied(0), 1800);
    return () => window.clearTimeout(timer);
  }, [nativeIdCopied]);
  const copied = !!copyFlash;
  function showError(value: unknown) {
    toasts.showFailure(value, t('records.page.operationFailed'), recordNext());
  }
  function showReadError(value: unknown) {
    toasts.showFailure(value, t('records.page.readFailed'), recordNext(), true);
  }
  function showNotice(text: string, protect = false) {
    toasts.showNotice(text, protect);
  }
  const initialized = useRef(false);
  const request = useRef(0);
  const detailRequest = useRef(0);
  const detailFreshness = useRef({ retry: 0, scan: 0 });
  useEffect(() => {
    // A host switch invalidates any local scan UI. The native worker may finish
    // later, but its result must not keep the newly selected host blocked.
    scanRequest.current++;
    scanningRef.current = false;
    backgroundScanningRef.current = false;
    setScanning(false); setBackgroundScanning(false); setScanProgress(null);
    initialized.current = false;
    remoteSnapshot.current = null;
    setRemoteCancelled(false);
    setRemoteAgentError(null);
    setModelCatalog([]);
    loadedFilter.current = '';
    setInitialListSettled(false);
    setScanMetadataReady(false);
    if (remoteTargetId !== 'local') {
      // Do not leave the previous local scan summary visible for one render
      // after switching hosts.
      setSourceFailures([]); setSessions([]); setScans([]); setProjects([]); setPrices([]); setUnfilteredTotal(0); setSelectedId(null);
      setFavoriteOnly(false); setProjectId('');
      setScanMetadataReady(true);
    }
  }, [remoteTargetId, remoteReads.identity]);
  const dates = useMemo(() => rangeDates(rangeKey, customFrom, customTo), [rangeKey, customFrom, customTo]);
  const toolKey = tools.map((item) => item.id).join('|');
  const filter = useMemo<HistoryFilter>(() => ({
    toolId: toolId || null, model: model.trim() || null, projectId: projectId || null,
    search: search.trim() || null, fromMs: dates.from ? new Date(`${dates.from}T00:00:00`).getTime() : null,
    toMs: dates.to ? (() => { const next = new Date(`${dates.to}T00:00:00`); next.setDate(next.getDate() + 1); return next.getTime(); })() : null,
    favoriteOnly, tools: toolKey ? toolKey.split('|') : null,
  }), [toolId, model, projectId, search, dates, favoriteOnly, toolKey]);

  const filterRef = useRef(filter); filterRef.current = filter;
  const loadedFilter = useRef('');
  const load = useCallback(async (current: HistoryFilter, refresh = false, revalidate = false) => {
    if (!nativeAvailable) return false;
    if (remoteTargetId !== 'local') {
      const applySnapshot = (snapshot: RemoteHistorySnapshot, current: HistoryFilter) => {
        const rows = new Map(snapshot.sessions.map((item) => [item.id, item]));
        const query = current.search?.toLowerCase();
        const items = [...rows.values()].filter((item) => {
          if (current.toolId && item.toolId !== current.toolId) return false;
          if (current.tools?.length && !current.tools.includes(item.toolId)) return false;
          if (current.favoriteOnly && !item.favorite) return false;
          if (current.projectId === '__unknown__' ? !!item.projectId : current.projectId && item.projectId !== current.projectId) return false;
          if (current.model === '__unknown__' ? !!item.model : current.model && item.model !== current.model) return false;
          if (query && !`${item.title} ${item.nativeId ?? ''} ${item.cwd ?? ''} ${item.model ?? ''}`.toLowerCase().includes(query)) return false;
          if (current.fromMs !== null && current.fromMs !== undefined && (item.updatedAt ?? 0) < current.fromMs) return false;
          if (current.toMs !== null && current.toMs !== undefined && (item.updatedAt ?? 0) >= current.toMs) return false;
          return true;
        });
        if (!snapshot.sourceFailures.length) readingContexts.current.retainSessions(remoteTargetId, new Set(rows.keys()));
        setUnfilteredTotal(rows.size);
        loadedFilter.current = JSON.stringify(current);
        setSessions(items); setSourceFailures(snapshot.sourceFailures); remotePartial.current = snapshot.sourceFailures.length > 0;
        setModelCatalog([...new Set(snapshot.sessions.flatMap((item) => item.model ? [item.model] : []))].sort());
        const pending = pendingSession.current;
        pendingSession.current = null;
        setSelectedId((old) => pending && items.some((item) => item.id === pending) ? pending : old && items.some((item) => item.id === old) ? old : items[0]?.id ?? null);
        if (pending && items.some((item) => item.id === pending)) {
          requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`[data-session-id="${CSS.escape(pending)}"]`)?.scrollIntoView({ block: 'nearest' }));
        }
      };
      // Filtering an existing snapshot must not cancel an in-flight refresh.
      if (!refresh && !revalidate && remoteSnapshot.current) {
        applySnapshot(remoteSnapshot.current, current);
        return true;
      }
      const previous = listController.current;
      const controller = new AbortController(); listController.current = controller;
      const sequence = ++request.current;
      setFilterLoading(true); setListError(false); setRemoteCancelled(false); setRemoteAgentError(null);
      try {
        const pending = native.listRemoteNativeHistorySnapshot(remoteTargetId, refresh, {
          signal: controller.signal,
          swr: !refresh,
          onRevalidated: snapshot => {
            if (sequence !== request.current || controller.signal.aborted) return;
            remoteSnapshot.current = snapshot;
            applySnapshot(snapshot, filterRef.current);
            setListError(false);
            setRemoteAgentError(null);
            toasts.setError(null);
            setScanVersion(value => value + 1);
          },
          onRevalidateError: value => {
            if (sequence !== request.current || controller.signal.aborted) return;
            setListError(true);
            setRemoteAgentError(extractRemoteAgentFailure(value) ? value : null);
            if (remoteSnapshot.current) remoteSnapshot.current = { ...remoteSnapshot.current, sessions: remoteSnapshot.current.sessions.map(row => ({ ...row, stale: true })) };
            setSessions(rows => rows.map(row => ({ ...row, stale: true })));
            showReadError(value);
          },
        });
        previous?.abort();
        const snapshot = await pending;
        if (sequence !== request.current || controller.signal.aborted) return false;
        remoteSnapshot.current = snapshot;
        applySnapshot(snapshot, filterRef.current);
        setRemoteAgentError(null);
        toasts.setError(null);
        return true;
      } catch (value) {
        if (sequence === request.current && !controller.signal.aborted) {
          setListError(true);
          setRemoteAgentError(extractRemoteAgentFailure(value) ? value : null);
          if (remoteSnapshot.current) remoteSnapshot.current = { ...remoteSnapshot.current, sessions: remoteSnapshot.current.sessions.map(row => ({ ...row, stale: true })) };
          setSessions(rows => rows.map(row => ({ ...row, stale: true })));
          showReadError(value);
        }
        return false;
      } finally {
        if (sequence === request.current) { setFilterLoading(false); setInitialListSettled(true); }
      }
    }
    const sequence = ++request.current;
    const key = JSON.stringify(current); setFilterLoading(true); setListError(false);
    try {
      const items = (await native.listHistorySessions(current)) ?? [];
      if (sequence !== request.current || key !== JSON.stringify(filterRef.current)) return false;
      if (unfilteredQuery(current)) {
        setUnfilteredTotal(items.length);
        // A complete read is the record of which sessions still exist; forget the reading
        // place of the rest so the cache follows the index instead of growing.
        readingContexts.current.retainSessions(remoteTargetId, new Set(items.map((item) => item.id)));
      }
      loadedFilter.current = key;
      setSessions(items); toasts.setError(null);
      setModelCatalog((old) => { const next = [...new Set([...old, ...items.flatMap((item) => item.model ? [item.model] : [])])].sort(); return next.length === old.length ? old : next; });
      const pending = pendingSession.current;
      pendingSession.current = null;
      setSelectedId((old) => pending && items.some((item) => item.id === pending) ? pending : old && items.some((item) => item.id === old) ? old : items[0]?.id ?? null);
      if (pending && items.some((item) => item.id === pending)) {
        requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`[data-session-id="${CSS.escape(pending)}"]`)?.scrollIntoView({ block: 'nearest' }));
      }
      return true;
    } catch (value) {
      if (sequence === request.current && key === JSON.stringify(filterRef.current)) { setListError(true); showReadError(value); }
      return false;
    }
    finally { if (sequence === request.current) { setFilterLoading(false); setInitialListSettled(true); } }
  }, [remoteTargetId, native]);

  useEffect(() => {
    if (!active || !nativeAvailable || initialized.current) return;
    initialized.current = true;
    if (remoteTargetId !== 'local') { setProjects([]); setPrices([]); setScans([]); setScanMetadataReady(true); return; }
    void Promise.all([native.listProjects(), native.listHistoryPrices(), native.listHistoryScans()])
      .then(([knownProjects, knownPrices, knownScans]) => {
        const savedScans = Array.isArray(knownScans) ? knownScans : [];
        setProjects(Array.isArray(knownProjects) ? knownProjects : []); setPrices(Array.isArray(knownPrices) ? knownPrices : []); setScans(savedScans);
        const latest = savedScans.reduce((max, scan) => Math.max(max, scan.scannedAt), 0);
        if (latest) { lastScan.current = latest; setLastScanAt(latest); }
      })
      .catch(value => showReadError(value))
      .finally(() => setScanMetadataReady(true));
  }, [active, remoteTargetId]);

  // Scans are incremental, so the index is refreshed whenever the page is shown and
  // periodically while it stays open; today's numbers then track running sessions.
  useEffect(() => {
    // Give the saved index the first disk read before discovering native logs.
    if (!active || !nativeAvailable || !initialListSettled || !scanMetadataReady || remoteTargetId !== 'local') return;
    const run = () => { if (Date.now() - lastScan.current > 45_000) void refresh(false, true); };
    run();
    const timer = window.setInterval(run, 120_000);
    return () => window.clearInterval(timer);
  }, [active, initialListSettled, scanMetadataReady, remoteTargetId]);

  useEffect(() => {
    if (!active || remoteTargetId === 'local') return;
    // Revalidate on return; filters reuse this page's bounded source snapshot.
    loadedFilter.current = '';
    remoteSnapshot.current = null;
    const timer = window.setInterval(() => {
      if (!listController.current || listController.current.signal.aborted) return;
      void load(filterRef.current, false, true).then((loaded) => { if (loaded) setScanVersion(value => value + 1); });
    }, 120_000);
    return () => window.clearInterval(timer);
  }, [active, remoteTargetId, load]);

  useEffect(() => {
    if (!initialized.current || !active) return;
    if (loadedFilter.current === JSON.stringify(filter)) return;
    const timer = window.setTimeout(() => { void load(filter); }, loadedFilter.current ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [filter, active, load]);

  useEffect(() => {
    const sequence = ++detailRequest.current;
    const fresh = detailFreshness.current.retry !== detailRetry;
    const refreshed = detailFreshness.current.scan !== scanVersion;
    detailFreshness.current = { retry: detailRetry, scan: scanVersion };
    setDetailError('');
    if (!active || tab !== 'sessions' || !selectedId || !nativeAvailable) { setDetail(null); return; }
    if (remoteTargetId !== 'local') {
      const controller = new AbortController();
      setDetail((current) => current?.session.id === selectedId ? current : null);
      // Bypass the frontend detail cache after a list refresh, but reuse the
      // source just fetched by the backend instead of downloading it again.
      void native.getRemoteNativeHistory(remoteTargetId, selectedId, {
        signal: controller.signal,
        fresh,
        bypassCache: refreshed,
      }).then((value) => {
        if (sequence !== detailRequest.current) return;
        setDetail(value);
      }).catch((value) => {
        if (sequence === detailRequest.current) {
          if (extractRemoteAgentFailure(value)) setRemoteAgentError(value);
          setDetailError(formatFailure(value, t('records.page.detailFailed'), t('records.page.detailFailedNext')));
        }
      });
      return () => { controller.abort(); detailRequest.current++; };
    }
    void native.getHistorySession(selectedId).then((value) => {
      if (sequence !== detailRequest.current) return;
      setDetail(value);
    })
      .catch((value) => { if (sequence === detailRequest.current) setDetailError(formatFailure(value, t('records.page.detailFailed'), t('records.page.detailFailedNext'))); });
    return () => { detailRequest.current++; };
  }, [active, tab, selectedId, detailRetry, scanVersion, remoteTargetId, native, t]);

  const selected = detail?.session.id === selectedId ? detail : null;
  const selectedFacet = tools.find((item) => item.id === selected?.session.toolId)?.association;
  const openedTrail = useMemo(() => selected && selectedFacet?.state === 'available' ? childTrail(selected.children, childPath) : null, [selected, selectedFacet?.state, childPath]);
  const openedChild = openedTrail && childPath.length > 0 && openedTrail.length === childPath.length ? openedTrail[openedTrail.length - 1] : null;
  const readerDetail = useMemo(() => selected && openedChild ? { ...selected, messages: openedChild.messages, session: { ...selected.session, messageCount: openedChild.messages.length } } : selected, [selected, openedChild]);
  const openChild = useCallback((key: string) => setChildPath((path) => [...path, key]), []);
  const readerKey = readerDetail && !(openedChild && !openedChild.readable) ? readingKey(remoteTargetId, readerDetail.session.id, childPath) : '';
  // Read once per opened conversation: the reader only consumes it on mount, and a fresh
  // object on every save would re-render the whole transcript.
  const readerContext = useMemo(() => readerKey ? readingContexts.current.get(readerKey) : undefined, [readerKey]);
  const saveReading = useCallback((settings: ReadingSettings) => { if (readerKey) readingContexts.current.update(readerKey, settings); }, [readerKey]);
  const yolo = tools.find((item) => item.id === selected?.session.toolId)?.yoloAvailable ?? false;
  const originalCwdMissing = remoteTargetId === 'local' && !!selected?.originalCwdMissing;
  const activeDirectoryOverride = selected && directoryOverride?.sessionId === selected.session.id ? directoryOverride.path : null;
  const effectiveRecoveryDir = activeDirectoryOverride ?? selected?.effectiveCwd ?? (!originalCwdMissing ? selected?.session.cwd : null) ?? null;
  const canPlanResume = !!selected && (!selected.resumeReason || !!activeDirectoryOverride);
  const canRecoverMissingDir = remoteTargetId === 'local' && !!selected && !!selected.session.nativeId && !selected.session.stale && (originalCwdMissing || (!!selected.resumeReason && !effectiveRecoveryDir));
  const shownRecoveryError = selected && recoveryError?.sessionId === selected.session.id ? recoveryError.text : '';
  const resumeKey = selected ? JSON.stringify([selected.session.id, selected.session.updatedAt, selected.session.projectId,
    selected.session.cwd, selected.effectiveCwd ?? null, selected.originalCwdMissing ?? false, activeDirectoryOverride, selected.resumeReason, mode, yolo]) : '';
  const readyCommand = resumeCommand?.key === resumeKey ? resumeCommand.text : '';
  // Desktop-form CLIs never open in the workbench, matching failedInWorkbench().
  const selectedDescriptor = selected ? tools.find((item) => item.id === selected.session.toolId) : undefined;
  const conversationRequest = selected && remoteTargetId === 'local' && canPlanResume
    ? historyConversationRequest(
        selectedDescriptor,
        interactionPreference,
        { ...selected.session, effectiveCwd: selected.effectiveCwd },
        mode,
        activeDirectoryOverride,
      )
    : null;
  const remoteResumeAsConversation = selected && remoteTargetId !== 'local' && !selected.resumeReason
    ? canResumeRemoteAsConversation(selectedDescriptor, interactionPreference, selected.session, mode)
    : false;
  const resumeAsConversation = !!conversationRequest || remoteResumeAsConversation;
  const resumeInWorkbench = resumeAsConversation || (resumeTarget === 'workbench' && !!selected && selectedDescriptor?.launchForm !== 'desktop');
  const shownResumeError = resumeError?.key === resumeKey ? resumeError.text : selected?.resumeReason ?? '';
  const selectedSessionId = selected?.session.id;
  // Another session (or a changed default) starts from the default; returning to the same one keeps the user's pick.
  const modeBasis = useRef('');
  useEffect(() => {
    if (!selectedSessionId) return;
    const basis = JSON.stringify([selectedSessionId, defaultMode, yolo]);
    if (modeBasis.current === basis) return;
    modeBasis.current = basis;
    setMode(defaultMode === 'yolo' && yolo ? 'yolo' : 'normal');
  }, [selectedSessionId, defaultMode, yolo]);
  useEffect(() => { if (selected && !yolo && mode === 'yolo') setMode('normal'); }, [selected, yolo, mode]);
  useEffect(() => {
    setResumeCommand(null);
    setResumeError(null);
    if (!selected || !canPlanResume || !nativeAvailable || (mode === 'yolo' && !yolo)) {
      return;
    }
    let live = true;
    // A remote record resumes on its own host; the remote planner names what runs there.
    const planned = remoteTargetId === 'local'
      ? native.copyHistoryResumeCommand(selected.session.id, mode, activeDirectoryOverride)
      : native.copyRemoteHistoryResumeCommand(remoteTargetId, selected.session.id, mode);
    void planned.then((text) => { if (live) { setResumeCommand({ key: resumeKey, text }); setResumeError(null); } })
      .catch((value) => { if (live) { setResumeCommand(null); setResumeError({ key: resumeKey, text: formatFailure(value, t('records.page.operationFailed'), recordNext()) }); } });
    return () => { live = false; };
  }, [resumeKey]);
  useEffect(() => { setChildPath([]); }, [selectedId]);
  useEffect(() => {
    if (!childPath.length || !selected) return;
    if (!openedTrail) setChildPath([]);
  }, [childPath, selected, openedTrail]);

  useEffect(() => {
    if (!(scanning || backgroundScanning) || !active) return;
    const poll = () => { void native.getHistoryScanProgress().then(setScanProgress).catch(() => {}); };
    poll(); const timer = window.setInterval(poll, 700);
    return () => window.clearInterval(timer);
  }, [scanning, backgroundScanning, active]);

  useEffect(() => {
    if (!backgroundScanning || !active || sessionTotal.current) return;
    // Refreshes commit bounded batches while the native scan is running. Read the
    // index periodically so a cold scan can show its first sessions immediately.
    let reading = false;
    const timer = window.setInterval(async () => {
      if (reading) return;
      reading = true;
      try { await load(filterRef.current); } finally { reading = false; }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [backgroundScanning, active, load]);

  async function refresh(announce = true, auto = false) {
    if (!nativeAvailable || scanningRef.current || backgroundScanningRef.current) return;
    if (remoteTargetId !== 'local') {
      const loaded = await load(filterRef.current, !auto, true);
      if (!loaded) return;
      if (!auto) setScanVersion((value) => value + 1);
      if (announce && !remotePartial.current) showNotice(t('records.page.remoteRefreshed'));
      return;
    }
    const sequence = ++scanRequest.current; scanningRef.current = true;
    setScanning(true); setScanMode(auto ? 'auto' : 'manual');
    if (!auto) { toasts.clear(); }
    try {
      // Keep the visible list responsive: read the saved index first and let
      // native log discovery continue in the background. This applies to the
      // automatic refresh as well, whose cold scan can take minutes on a large
      // local history directory.
      if (!auto || loadedFilter.current !== JSON.stringify(filterRef.current)) await load(filterRef.current);
      if (sequence !== scanRequest.current) return;
      scanningRef.current = false;
      setScanning(false);
      setScanProgress(null);
      if (!auto && announce) showNotice(t('records.page.refreshed'));
      backgroundScanningRef.current = true;
      setBackgroundScanning(true);
      void native.refreshHistory().then((reports) => {
        if (sequence !== scanRequest.current) return;
        setScans(Array.isArray(reports) ? reports : []); lastScan.current = Date.now(); setLastScanAt(lastScan.current); setScanVersion((value) => value + 1);
        // The scan writes the index in batches. Read the completed snapshot so
        // newly discovered sessions appear without waiting for the next visit.
        void load(filterRef.current);
      }).catch((value) => { if (sequence === scanRequest.current && !auto) showError(value); })
        .finally(() => {
          if (sequence === scanRequest.current) {
            backgroundScanningRef.current = false;
            setBackgroundScanning(false);
            setScanProgress(null);
          }
        });
    } catch (value) {
      if (sequence === scanRequest.current) showError(value);
      scanningRef.current = false;
      setScanning(false);
      setScanProgress(null);
    }
  }
  function cancelRemoteRead() {
    request.current++;
    listController.current?.abort();
    setFilterLoading(false);
    setRemoteCancelled(true);
    setInitialListSettled(true);
  }
  async function cancelScan() {
    scanRequest.current++; scanningRef.current = false; backgroundScanningRef.current = false;
    setScanning(false); setBackgroundScanning(false); setScanProgress(null); toasts.clear();
    try { await native.cancelHistoryRefresh(); showNotice(t('records.page.scanStopped')); }
    catch (value) { showError(value); }
  }

  async function favorite() {
    if (remoteTargetId !== 'local' || !selected || favoriteBusy) return;
    setFavoriteBusy(true);
    try {
      await native.setHistoryFavorite(selected.session.id, !selected.session.favorite);
      setScanVersion(value => value + 1);
      setDetail((current) => current?.session.id === selected.session.id ? { ...current, session: { ...current.session, favorite: !selected.session.favorite } } : current);
      await load(filter);
    } catch (value) { showError(value); }
    finally { setFavoriteBusy(false); }
  }

  async function assignProject(next: string) {
    if (remoteTargetId !== 'local' || !selected) return;
    try {
      await native.setHistoryProject(selected.session.id, next || null);
      setScanVersion(value => value + 1);
      const updated = await native.getHistorySession(selected.session.id);
      setDetail((current) => current?.session.id === updated.session.id ? updated : current);
      await load(filter);
    } catch (value) { showError(value); }
  }

  async function copyNativeId() {
    const nativeId = selected?.session.nativeId?.trim();
    if (!nativeId) return;
    toasts.clear();
    try {
      if (!await writeClipboard(nativeId)) throw new Error('clipboard');
      showNotice(t('records.page.nativeIdCopied'));
      setNativeIdCopied((value) => value + 1);
    } catch {
      setNativeIdCopied(0);
      showError(t('records.page.nativeIdCopyFailed'));
    }
  }

  async function pickDirectoryAndResume() {
    if (!selected || remoteTargetId !== 'local' || busy || recoveryAction) return;
    let picked: string | string[] | null = null;
    try {
      picked = await open({ directory: true, multiple: false, title: t('records.page.pickRecoveryDirTitle') });
    } catch (value) {
      showError(value);
      return;
    }
    if (typeof picked !== 'string' || !picked.trim()) return;
    const chosen = picked.trim();
    setDirectoryOverride({ sessionId: selected.session.id, path: chosen });
    setRecoveryError(null);
    setRecoveryAction('pick');
    setBusy(true);
    toasts.clear();
    const request = historyConversationRequest(
      selectedDescriptor,
      interactionPreference,
      { ...selected.session, effectiveCwd: selected.effectiveCwd },
      mode,
      chosen,
    );
    try {
      const result = request
        ? await native.launchCli(request)
        : await native.resumeHistorySession(selected.session.id, mode, chosen);
      const opened = workbenchSessionId(result);
      if (opened) {
        onWorkbenchSession?.(opened);
        return;
      }
      showNotice(t('records.page.resumeRequested'));
    } catch (value) {
      const detailText = formatFailure(value, t('records.page.operationFailed'), recordNext());
      const keepIdText = selected.session.nativeId
        ? ` ${t('records.page.recoveryFailedKeepId', { id: selected.session.nativeId })}`
        : '';
      setRecoveryError({ sessionId: selected.session.id, text: `${detailText}${keepIdText}` });
      showError(value);
    } finally {
      setRecoveryAction('');
      setBusy(false);
    }
  }

  async function recreateOriginalDirectoryAndResume() {
    if (!selected || remoteTargetId !== 'local' || !selected.session.cwd || busy || recoveryAction) return;
    setRecoveryError(null);
    setRecoveryAction('recreate');
    setBusy(true);
    toasts.clear();
    try {
      await native.recreateHistoryDirectory(selected.session.id);
      setDirectoryOverride((current) => current?.sessionId === selected.session.id ? null : current);
      const updated = await native.getHistorySession(selected.session.id);
      setDetail((current) => current?.session.id === updated.session.id ? updated : current);
      setScanVersion((value) => value + 1);
      const request = historyConversationRequest(
        selectedDescriptor,
        interactionPreference,
        { ...updated.session, effectiveCwd: updated.effectiveCwd },
        mode,
        null,
      );
      const result = request
        ? await native.launchCli(request)
        : await native.resumeHistorySession(updated.session.id, mode);
      const opened = workbenchSessionId(result);
      if (opened) {
        onWorkbenchSession?.(opened);
        return;
      }
      showNotice(t('records.page.recreateSuccess'));
    } catch (value) {
      const detailText = formatFailure(value, t('records.page.operationFailed'), recordNext());
      const keepIdText = selected.session.nativeId
        ? ` ${t('records.page.recoveryFailedKeepId', { id: selected.session.nativeId })}`
        : '';
      setRecoveryError({ sessionId: selected.session.id, text: `${detailText}${keepIdText}` });
      showError(value);
    } finally {
      setRecoveryAction('');
      setBusy(false);
    }
  }

  async function copy() {
    if (!readyCommand) return;
    toasts.clear();
    try { if (!await writeClipboard(readyCommand)) throw new Error('clipboard'); showNotice(copiedCommandText()); setCopyFlash((value) => value + 1); }
    catch { setCopyFlash(0); if (commandRef.current) commandRef.current.open = true; showError(t('records.page.copyFailed')); }
  }

  async function resume(interaction: 'preferred' | 'terminal' = 'preferred') {
    if (!selected || !readyCommand) return;
    setRecoveryError(null);
    setBusy(true); toasts.clear();
    const request = interaction === 'preferred' ? conversationRequest : null;
    const remote = !request && remoteTargetId !== 'local';
    const remoteInteraction: 'acp' | 'terminal' = interaction === 'preferred' && remoteResumeAsConversation ? 'acp' : 'terminal';
    try {
      // A remote record continues on its own host, in the directory it ran in.
      const result = request ? await native.launchCli(request)
        : remote ? await native.resumeRemoteHistorySession(remoteTargetId, selected.session.id, mode, remoteInteraction)
        : await native.resumeHistorySession(selected.session.id, mode, activeDirectoryOverride);
      const opened = workbenchSessionId(result);
      if (opened) {
        // The workbench reports a local launch itself; a remote one says here when it had to add a project.
        if (remote && result.warnings?.length) showNotice(result.warnings.join('\n'));
        onWorkbenchSession?.(opened); return;
      }
      showNotice(t('records.page.resumeRequested'));
    }
    catch (value) {
      const desktop = tools.find((item) => item.id === selected.session.toolId)?.launchForm === 'desktop';
      if (request && onWorkbenchFailure) {
        onWorkbenchFailure({ detail: formatFailure(value, t('records.page.operationFailed'), t('records.page.resumeConversationNext')), retry: { kind: 'launch', request } });
        return;
      }
      if (remote && remoteInteraction === 'acp' && onWorkbenchFailure) {
        onWorkbenchFailure({ detail: formatFailure(value, t('records.page.operationFailed'), t('records.page.resumeConversationNext')), retry: { kind: 'resume', id: selected.session.id, mode, targetId: remoteTargetId, interaction: 'acp' } });
        return;
      }
      if (await failedInWorkbench(desktop)) {
        onWorkbenchFailure?.({ detail: formatFailure(value, t('records.page.operationFailed'), recordNext()), retry: { kind: 'resume', id: selected.session.id, mode, targetId: remote ? remoteTargetId : undefined, interaction: remote ? remoteInteraction : undefined, directoryOverride: activeDirectoryOverride ?? undefined } });
        return;
      }
      showError(value);
    }
    finally { setBusy(false); }
  }

  function canQuickResume(item: HistorySession) {
    if (item.stale || !item.nativeId) return false;
    const descriptor = tools.find((candidate) => candidate.id === item.toolId);
    return descriptor?.resume?.state !== 'unsupported';
  }

  async function quickResumeSession(item: HistorySession) {
    if (busy || !canQuickResume(item)) return;
    const descriptor = tools.find((candidate) => candidate.id === item.toolId);
    const sessionYolo = descriptor?.yoloAvailable ?? false;
    const sessionMode: 'normal' | 'yolo' = defaultMode === 'yolo' && sessionYolo ? 'yolo' : 'normal';
    const request = remoteTargetId === 'local'
      ? historyConversationRequest(descriptor, interactionPreference, item, sessionMode)
      : null;
    const remote = !request && remoteTargetId !== 'local';
    const remoteInteraction: 'acp' | 'terminal' = remote && canResumeRemoteAsConversation(descriptor, interactionPreference, item, sessionMode) ? 'acp' : 'terminal';
    setBusy(true); toasts.clear();
    try {
      const result = request ? await native.launchCli(request)
        : remote ? await native.resumeRemoteHistorySession(remoteTargetId, item.id, sessionMode, remoteInteraction)
        : await native.resumeHistorySession(item.id, sessionMode);
      const opened = workbenchSessionId(result);
      if (opened) {
        if (remote && result.warnings?.length) showNotice(result.warnings.join('\n'));
        onWorkbenchSession?.(opened);
        return;
      }
      showNotice(t('records.page.resumeRequested'));
    } catch (value) {
      const desktop = descriptor?.launchForm === 'desktop';
      if (request && onWorkbenchFailure) {
        onWorkbenchFailure({ detail: formatFailure(value, t('records.page.operationFailed'), t('records.page.resumeConversationNext')), retry: { kind: 'launch', request } });
        return;
      }
      if (remote && remoteInteraction === 'acp' && onWorkbenchFailure) {
        onWorkbenchFailure({ detail: formatFailure(value, t('records.page.operationFailed'), t('records.page.resumeConversationNext')), retry: { kind: 'resume', id: item.id, mode: sessionMode, targetId: remoteTargetId, interaction: 'acp' } });
        return;
      }
      if (await failedInWorkbench(desktop)) {
        onWorkbenchFailure?.({ detail: formatFailure(value, t('records.page.operationFailed'), recordNext()), retry: { kind: 'resume', id: item.id, mode: sessionMode, targetId: remote ? remoteTargetId : undefined, interaction: remote ? remoteInteraction : undefined } });
        return;
      }
      showError(value);
    } finally { setBusy(false); }
  }

  function focusSession(next: HistorySession | undefined) {
    if (!next) return;
    const index = orderedSessions.findIndex((item) => item.id === next.id);
    setVisibleSessionCount((count) => Math.max(count, index + 1));
    setSelectedId(next.id);
    requestAnimationFrame(() => {
      const target = document.querySelector<HTMLButtonElement>(`[data-session-id="${CSS.escape(next.id)}"]`);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'nearest' });
    });
  }
  function moveSession(current: HistorySession, step: 1 | -1) {
    const index = orderedSessions.findIndex((item) => item.id === current.id);
    if (index < 0 || orderedSessions.length < 2) return;
    focusSession(orderedSessions[(index + step + orderedSessions.length) % orderedSessions.length]);
  }

  async function exportSession(format: 'markdown' | 'json') {
    if (!selected) return;
    try {
      const destination = await save({ title: t('records.page.exportTitle'), defaultPath: `cliora-session-${selected.session.nativeId ?? selected.session.id.slice(0, 8)}.${format === 'json' ? 'json' : 'md'}`,
        filters: [{ name: format === 'json' ? 'JSON' : 'Markdown', extensions: [format === 'json' ? 'json' : 'md'] }] });
      if (!destination) return;
      toasts.clear();
      const path = await native.exportHistorySession(selected.session.id, format, destination);
      showNotice(t('records.page.exported', { path }));
    } catch (value) { showError(value); }
  }

  const toolName = (id: string) => tools.find((item) => item.id === id)?.name ?? id;
  const detailRef = useRef<HTMLDivElement>(null);
  const commandRef = useRef<HTMLDetailsElement>(null);
  const actionsRef = useDisclosure();
  function selectSession(id: string) {
    setSelectedId(id); setMobileDetail(true);
    requestAnimationFrame(() => {
      if (window.matchMedia('(max-width: 760px)').matches) detailRef.current?.querySelector('button')?.focus({ preventScroll: true });
    });
  }
  useLayoutEffect(() => { detailRef.current?.scrollTo({ top: 0 }); }, [selectedId, childPath]);
  // Declared after the reset above so a conversation read before returns to its own place.
  const readerKeyRef = useRef('');
  // While a restored place settles (deferred Markdown, fonts), keep re-applying it instead of
  // recording the shifting layout; the reader's own scrolling ends that at once.
  const settling = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    readerKeyRef.current = readerKey;
    settling.current?.();
    const container = detailRef.current;
    const position = readerKey ? readingContexts.current.get(readerKey)?.position : null;
    if (!readerKey || !container || !position) return;
    restorePosition(container, position);
    const reader = container.querySelector<HTMLElement>('[data-reader-root]');
    const observer = new ResizeObserver(() => { if (readerKeyRef.current === readerKey) restorePosition(container, position); });
    if (reader) observer.observe(reader);
    const stop = () => {
      observer.disconnect(); window.clearTimeout(timer);
      for (const name of ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const) container.removeEventListener(name, stop);
      if (settling.current === stop) settling.current = null;
    };
    const timer = window.setTimeout(stop, 1200);
    for (const name of ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const) container.addEventListener(name, stop, { passive: true });
    settling.current = stop;
  }, [readerKey]);
  const scrollFrame = useRef(0);
  useEffect(() => () => { cancelAnimationFrame(scrollFrame.current); settling.current?.(); }, []);
  function rememberPosition() {
    if (scrollFrame.current) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = 0;
      const key = readerKeyRef.current;
      const container = detailRef.current;
      // A hidden page or tab collapses the scroll box; that is not where the reader stopped.
      if (!key || !container || settling.current || !activeRef.current || tabRef.current !== 'sessions') return;
      const position = capturePosition(container);
      if (position) readingContexts.current.update(key, { position });
    });
  }
  const retryFocus = useRef(false);
  useLayoutEffect(() => {
    if (detailError || !retryFocus.current) return;
    retryFocus.current = false;
    detailRef.current?.querySelector<HTMLElement>('[data-reader-find]')?.focus({ preventScroll: true });
  }, [detailError]);
  function retryDetail() {
    if (detailRef.current?.contains(document.activeElement)) retryFocus.current = true;
    setDetailRetry((value) => value + 1);
  }
  // A failed refresh of the open conversation keeps its last read on screen and says so
  // next to the reader instead of disappearing behind the kept transcript.
  const detailNotice = useMemo(() => detailError ? <div className={styles.detailStale}><StatusBanner tone="error" action={<Button size="sm" onClick={retryDetail}>{t('records.page.reloadSession')}</Button>}>{`${t('records.page.detailStale')} ${detailError}`}</StatusBanner></div> : null, [detailError, t]);
  const groupedSessions = useMemo(() => {
    const groups = new Map<SessionGroup, HistorySession[]>();
    const sorted = [...sessions].sort((a, b) => sort === 'messages' ? b.messageCount - a.messageCount : sort === 'oldest' ? (a.updatedAt ?? Infinity) - (b.updatedAt ?? Infinity) : (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    if (sort !== 'recent') return [{ group: 'earlier' as SessionGroup, items: sorted }];
    for (const item of sorted) {
      const group: SessionGroup = item.favorite ? 'favorite' : groupOf(item.updatedAt);
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group)!.push(item);
    }
    return (['favorite', 'today', 'yesterday', 'week', 'earlier', 'unknown'] as const)
      .flatMap((group) => groups.has(group) ? [{ group, items: groups.get(group)! }] : []);
  }, [sessions, sort]);
  const orderedSessions = useMemo(() => groupedSessions.flatMap((group) => group.items), [groupedSessions]);
  useEffect(() => { setVisibleSessionCount(80); }, [filter, sort]);
  useEffect(() => {
    const index = orderedSessions.findIndex((item) => item.id === selectedId);
    if (index >= 0) setVisibleSessionCount((count) => Math.max(count, Math.ceil((index + 1) / 80) * 80));
  }, [orderedSessions, selectedId, filter, sort]);
  const listVisible = active && tab === 'sessions';
  const sessionList = useRef<HTMLDivElement>(null);
  const listScrollTop = useRef(0);
  useLayoutEffect(() => {
    if (listVisible && sessionList.current) sessionList.current.scrollTop = listScrollTop.current;
  }, [listVisible]);
  let remainingSessions = visibleSessionCount;
  const visibleGroups = listVisible ? groupedSessions.flatMap(({ group, items }) => {
    const visible = items.slice(0, Math.max(0, remainingSessions));
    remainingSessions -= items.length;
    return visible.length ? [{ group, items: visible, total: items.length }] : [];
  }) : [];
  const activeFilters = useMemo(() => {
    const items: Array<{ key: string; label: string; clear: () => void }> = [];
    if (toolId) items.push({ key: 'tool', label: t('records.page.chipTool', { name: toolName(toolId) }), clear: () => setToolId('') });
    if (tab === 'sessions' && search.trim()) items.push({ key: 'search', label: t('records.page.chipSearch', { query: search.trim() }), clear: () => setSearch('') });
    if (tab === 'sessions' && favoriteOnly) items.push({ key: 'favorite', label: t('records.page.favoriteOnly'), clear: () => setFavoriteOnly(false) });
    if (projectId) items.push({ key: 'project', label: t('records.page.chipProject', { name: projectId === '__unknown__' ? t('records.page.unclassified') : projects.find((item) => item.id === projectId)?.name ?? projectId }), clear: () => setProjectId('') });
    if (model) items.push({ key: 'model', label: t('records.page.chipModel', { name: model === '__unknown__' ? t('records.page.modelUnknown') : model }), clear: () => setModel('') });
    if (rangeKey !== 'all') items.push({ key: 'range', label: t('records.page.chipTime', { name: rangeKey === 'custom' ? rangeCaption(dates.from, dates.to) || t('records.page.preset.custom') : rangePresets().find((item) => item.id === rangeKey)?.label ?? rangeKey }), clear: () => setRangeKey('all') });
    return items;
  }, [toolId, tab, search, favoriteOnly, projectId, model, rangeKey, projects, dates, tools]);
  // The favorite toggle in the filter bar shows and clears its own state; the rest read as chips.
  const filterChips = activeFilters.filter((item) => item.key !== 'favorite');
  const advancedFilterCount = [projectId, model, rangeKey !== 'all'].filter(Boolean).length;
  function clearAllFilters() {
    setToolId(''); setSearch(''); setFavoriteOnly(false); setProjectId(''); setModel(''); setRangeKey('all');
  }

  const notify: UsageNotify = { status: (text, protect) => showNotice(text, protect), alert: showError, readAlert: showReadError, clear: () => { toasts.clear(); } };
  function openSession(id: string) {
    const hasFilters = !!(search.trim() || favoriteOnly || toolId || model || projectId || rangeKey !== 'all');
    pendingSession.current = hasFilters || !sessions.some((item) => item.id === id) ? id : null;
    clearAllFilters();
    setChildPath([]);
    setTab('sessions');
    selectSession(id);
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`[data-session-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' }));
  }

  const availableRemoteSources = remoteTargetId !== 'local' ? remoteSnapshot.current?.availableSources : undefined;
  const unindexedTools = tools.flatMap(tool => availableRemoteSources && !availableRemoteSources.includes(tool.id)
    ? [{ ...tool, history: { state: 'unsupported' as const, reason: t('records.page.remoteHistoryUnavailable') } }]
    : tool.history.state === 'unsupported' ? [tool] : []);
  const selectedUnindexed = unindexedTools.find((tool) => tool.id === toolId) ?? null;
  const indexGap = !listError && !filterLoading && !!selectedUnindexed;
  if (!nativeAvailable) return <EmptyState icon="records" title={t('records.page.nativeTitle')} detail={t('records.page.nativeDetail')} />;
  return <section className={styles.page} aria-label={t('records.page.label')} data-host-target={remoteTargetId} data-mobile-detail={mobileDetail || undefined}><RemoteReadStatus state={remoteReads} /><RemoteRevalidatingNotice active={remoteReads.status.revalidating && !remoteReads.status.stale} /><RemoteAgentRecovery error={remoteAgentError} onRetry={() => void refresh()} />{sourceFailures.length > 0 && <StatusBanner tone="warning">{sourceFailures.map(item => `${tools.find(tool => tool.id === item.toolId)?.name ?? item.toolId}: ${item.message}`).join("；")}</StatusBanner>}
    <div className={styles.board}>
    <div className={styles.toolbar}><div className={styles.tabs} role="tablist" aria-label={t('records.page.typesAria')} onKeyDown={navigateChoices}>
      <button type="button" role="tab" id="records-sessions-tab" aria-controls="records-sessions-panel" tabIndex={tab === 'sessions' ? 0 : -1} aria-selected={tab === 'sessions'} onClick={() => setTab('sessions')}><Icon name="records" size={16} />{t('records.page.sessions')}{initialListSettled && !remoteCancelled && (!listError || sessions.length > 0) ? <Badge tone={tab === 'sessions' ? 'accent' : 'neutral'} className={styles.tabCount}>{sessions.length}</Badge> : null}</button>
      {remoteTargetId === 'local' && <button type="button" role="tab" id="records-usage-tab" aria-controls="records-usage-panel" tabIndex={tab === 'usage' ? 0 : -1} aria-selected={tab === 'usage'} onClick={() => setTab('usage')}><Icon name="connections" size={16} />{t('records.page.usage')}</button>}
    </div>{tab === 'sessions' && <div className={styles.filterBar} role="group" aria-label={t('records.page.filterBarAria')}>
      {remoteTargetId === 'local' && <FilterChip className={styles.favoriteToggle} active={favoriteOnly} icon={<span aria-hidden="true">{favoriteOnly ? '★' : '☆'}</span>} onClick={() => setFavoriteOnly((value) => !value)}>{t('records.page.favoriteOnly')}</FilterChip>}
      <details className={styles.advancedFilters}><summary title={t('records.page.moreFiltersHint')}><Icon name="sliders" size={14} />{t('records.page.moreFilters')}{advancedFilterCount > 0 && <Badge>{advancedFilterCount}</Badge>}</summary><div className={styles.advancedContent}>
        <DateRangeFilter value={rangeKey} customFrom={customFrom} customTo={customTo} presets={rangePresets()} onChange={setRangeKey}
          onCustomRange={(from, to) => { setCustomFrom(from); setCustomTo(to); setRangeKey('custom'); }} />
        {remoteTargetId === 'local' && <FilterSelect className={styles.barSelect} label={t('records.page.projectFilter')} value={projectId} options={[{ value: '', label: t('records.page.allProjects') }, { value: '__unknown__', label: t('records.page.unclassified') }, ...projects.map((item) => ({ value: item.id, label: item.name }))]} onChange={setProjectId} />}
        <FilterSelect className={styles.barSelect} label={t('records.page.modelFilter')} value={model} options={[{ value: '', label: t('records.page.allModels') }, { value: '__unknown__', label: t('records.page.modelUnknown') }, ...modelCatalog.map((item) => ({ value: item, label: item }))]} onChange={setModel} />
      </div></details>
    </div>}<Button className={styles.refresh} size="sm" icon={<Icon name="refresh" size={16} />} loading={scanning || (remoteTargetId !== 'local' && filterLoading)} disabled={backgroundScanning} aria-label={t(remoteTargetId === 'local' ? 'records.page.refreshAria' : 'records.page.remoteRefreshAria')} onClick={() => void refresh()}><span>{scanning || (remoteTargetId !== 'local' && filterLoading) ? t('records.page.refreshing') : t('records.page.refresh')}</span></Button></div>
    {scanning && scanMode === 'manual' && <p className={styles.caveat} role="status">{t('records.page.scanning', { tool: tools.find(item => item.id === scanProgress?.toolId)?.name ?? scanProgress?.toolId ?? '', progress: scanProgress?.totalSources ? `${scanProgress.completedSources} / ${scanProgress.totalSources}` : t('records.page.discovering') })}<span className={styles.progress} aria-hidden="true"><span style={scanProgress?.totalSources ? { width: `${Math.min(100, (scanProgress.completedSources / scanProgress.totalSources) * 100)}%` } : undefined} data-indeterminate={!scanProgress?.totalSources || undefined} /></span><Button size="sm" onClick={() => void cancelScan()}>{t('records.page.stopScan')}</Button></p>}
    {remoteTargetId !== 'local' && (filterLoading || remoteCancelled) && <div className={styles.remoteProgress} role="status"><span>{filterLoading ? t(remoteSlow ? 'records.page.remoteSlowHint' : 'records.page.remoteLoadingHint') : t('records.page.remoteCancelled')}</span><Button size="sm" variant="ghost" onClick={filterLoading ? cancelRemoteRead : () => void refresh()}>{t(filterLoading ? 'records.page.cancelRemoteRead' : 'records.page.retryList')}</Button></div>}
    {!sharedToasts && <ToastStack status={toasts.notice} alert={toasts.error} onDismiss={toasts.dismiss} />}
    <div className={styles.columns} id="records-sessions-panel" role="tabpanel" aria-labelledby="records-sessions-tab" hidden={tab !== 'sessions'}>
      <aside className={styles.sessionLibrary} aria-label={t('records.page.libraryAria')}>
        <div className={styles.filters}>
      <label className={styles.search}><span className="sr-only">{t('records.page.searchSr')}</span><SearchField className={styles.searchBox} label={t('records.page.searchLabel')} pageSearch title={searchShortcutHint()} value={search} onChange={setSearch} placeholder={t(remoteTargetId === 'local' ? 'records.page.searchPlaceholder' : 'records.page.remoteSearchPlaceholder')} /></label>
      <label className={styles.filterSelect}><span className="sr-only">{t('records.page.toolSr')}</span><FilterSelect label={t('records.page.toolFilter')} value={toolId} options={[{ value: '', label: t('records.page.allTools') }, ...toolOptions(tools)]} onChange={setToolId} /></label>
    </div>
    {filterChips.length > 0 && <div className={styles.activeFilters} aria-label={t('records.page.activeAria')}>
      {filterChips.map((item) => <FilterChip size="sm" active key={item.key} className={styles.filterChip} title={t('records.page.chipTitle')} onClick={item.clear}><span>{item.label}</span><Icon name="close" size={12} /></FilterChip>)}
      {activeFilters.length > 1 && <Button variant="ghost" size="sm" onClick={clearAllFilters}>{t('records.page.clearAll')}</Button>}
    </div>}
        <div className={styles.listToolbar}>{/* A failed refresh keeps the previous rows, so the count names itself as the last
          read instead of matching them against an unfiltered number from before the filter. */}
        <span>{filterLoading ? t('records.page.updating') : listError && sessions.length > 0 ? t('records.page.countStale', { count: sessions.length }) : activeFilters.length ? t('records.page.countFiltered', { filtered: sessions.length, total: Math.max(unfilteredTotal, sessions.length) }) : t('records.page.allSessions')}</span><select aria-label={t('records.page.sortAria')} value={sort} onChange={(event) => setSort(event.target.value)}><option value="recent">{t('records.page.sortRecent')}</option><option value="oldest">{t('records.page.sortOldest')}</option><option value="messages">{t('records.page.sortMessages')}</option></select></div>
      {listError && sessions.length > 0 && <div className={styles.staleBanner}><StatusBanner tone="error" action={<Button size="sm" onClick={() => void (remoteTargetId === 'local' ? load(filter) : refresh())}>{t('records.page.retryList')}</Button>}>{t('records.page.listStale')}</StatusBanner></div>}
      <div className={styles.list} ref={sessionList} onScroll={event => { if (listVisible) listScrollTop.current = event.currentTarget.scrollTop; }} aria-label={t('records.page.listAria')} aria-busy={filterLoading || undefined}>{sessions.length ? <>{visibleGroups.flatMap(({ group, items, total }, groupIndex) => [
        <div key={`group-${groupIndex}-${group}`} className={styles.group} role="presentation" aria-hidden="true">{sort === 'recent' ? groupLabel(group) : sort === 'messages' ? t('records.page.groupByMessages') : t('records.page.groupByTime')}<span>{total}</span></div>,
        ...items.map((item) => {
          const quickResumable = canQuickResume(item);
          const selectedRow = selectedId === item.id;
          return <div key={item.id} className={`${styles.sessionRow} ${selectedRow ? styles.selected : ''}`} data-resumable={quickResumable || undefined}>
            <button type="button" data-session-id={item.id} aria-current={selectedRow ? 'true' : undefined} className={`${styles.sessionButton} ${selectedRow ? styles.selected : ''}`} onClick={() => selectSession(item.id)} onDoubleClick={() => { if (quickResumable) void quickResumeSession(item); }} onKeyDown={(event) => { if (event.key === 'ArrowDown') { event.preventDefault(); moveSession(item, 1); } else if (event.key === 'ArrowUp') { event.preventDefault(); moveSession(item, -1); } else if (event.key === 'Home') { event.preventDefault(); focusSession(orderedSessions[0]); } else if (event.key === 'End') { event.preventDefault(); focusSession(orderedSessions[orderedSessions.length - 1]); } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && quickResumable) { event.preventDefault(); void quickResumeSession(item); } }}>
              <span className={styles.rowTop}><ToolIcon toolId={item.toolId} size={16} /><span>{toolName(item.toolId)}</span>{item.favorite && <span className={styles.favoriteMark} aria-label={t('records.page.favorited')}>★</span>}<time title={day(item.updatedAt)}>{rowTime(item.updatedAt)}</time></span>
              <strong className={styles.rowTitle} title={item.title}>{item.title || t('records.page.untitled')}</strong>
              <span className={styles.rowContext}><Icon name="folder" size={12} /><span title={item.cwd ?? undefined}>{projects.find((project) => project.id === item.projectId)?.name ?? item.cwd?.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? t('records.page.noProject')}</span><span className={styles.rowCount}>{t('records.reader.messageCount', { count: (item.messageCount ?? 0).toLocaleString() })}</span></span>
              {(item.partial || item.stale) && <small className={styles.sessionMeta}>{item.partial && <Badge tone="warning">{t('records.page.partial')}</Badge>}{item.stale && <Badge>{t('records.page.stale')}</Badge>}</small>}
            </button>
            {quickResumable && <button type="button" className={styles.rowResumePill} data-row-resume={item.id} disabled={busy} title={t('records.page.quickResumeTitle')} onClick={() => void quickResumeSession(item)}><Icon name="play" size={10} /><span>{t('records.page.quickResume')}</span></button>}
          </div>;
        }),
      ])}{listVisible && visibleSessionCount < sessions.length && <div ref={observeSentinel} className={styles.listSentinel} role="status">{t('records.page.loadingMore')}</div>}</> : <div className={styles.empty} role={listError ? 'alert' : 'status'}><span className="empty-symbol"><Icon name={listError ? 'alert' : 'search'} size={20} /></span><h3>{listError ? t('records.page.listFailed') : filterLoading && (!remoteSnapshot.current || remoteTargetId === 'local') ? t('records.page.loading') : remoteCancelled ? t('records.page.remoteCancelledTitle') : indexGap ? t('records.page.indexTitle') : activeFilters.length ? t('records.page.noMatch') : t('records.page.emptyTitle')}</h3><p>{listError ? t('records.page.listFailedHint') : filterLoading && (!remoteSnapshot.current || remoteTargetId === 'local') ? t(remoteTargetId === 'local' ? 'records.page.loadingHint' : 'records.page.remoteInitialHint') : remoteCancelled ? t('records.page.remoteCancelled') : indexGap ? selectedUnindexed?.history.reason : activeFilters.length ? t('records.page.noMatchHint') : t('records.page.emptyHint')}</p>{!listError && !filterLoading && !toolId && unindexedTools.map((tool) => <p key={tool.id}>{t('records.page.historyUnavailable', { tool: tool.name, reason: tool.history.reason })}</p>)}{listError ? <Button size="sm" onClick={() => void (remoteTargetId === 'local' ? load(filter) : refresh())}>{t('records.page.retryList')}</Button> : activeFilters.length > 0 && <Button variant="ghost" size="sm" onClick={clearAllFilters}>{t('records.page.clearAll')}</Button>}</div>}</div>
        <details className={styles.coverage}><summary>{remoteTargetId !== 'local' ? t('records.page.remoteCoverage') : scanning || backgroundScanning ? t('records.page.syncing') : lastScanAt ? t('records.page.syncedAt', { time: timeOfDay(new Date(lastScanAt)) }) : t('records.page.localOnly')}{remoteTargetId === 'local' && scans.some((item) => item.failedCount || item.incomplete) ? t('records.page.partialSuffix') : ''}</summary>{remoteTargetId !== 'local' && <span>{t('records.page.remoteHistoryBounds')}</span>}{scans.length || unindexedTools.length ? <>{scans.map((item) => <span key={item.toolId}>{t('records.page.scanEntry', { tool: toolName(item.toolId), count: item.sourceCount })}{item.failedCount ? t('records.page.scanFailed', { count: item.failedCount }) : ''}{item.incomplete ? t('records.page.scanIncomplete') : ''}</span>)}{scans.flatMap((item) => item.detail && (item.failedCount || item.incomplete) ? item.detail.split('\n').filter(Boolean).map((line, index) => <span key={`${item.toolId}-failure-${index}`} className={styles.scanFailure}>{toolName(item.toolId)}：{line}</span>) : [])}{unindexedTools.map((tool) => <span key={tool.id}>{t('records.page.historyUnavailable', { tool: tool.name, reason: tool.history.reason })}</span>)}</> : <span>{t('records.page.scanEmpty')}</span>}</details>
      </aside>
      <div className={styles.detail} ref={detailRef} onScroll={rememberPosition}>
        <Button variant="ghost" size="sm" className={styles.backToList} onClick={() => { setMobileDetail(false); if (selectedId) requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`[data-session-id="${CSS.escape(selectedId)}"]`)?.focus()); }}>{t('records.page.backToList')}</Button>
        {selected ? <>
        <div className={styles.detailBar}>
        {openedChild && openedTrail ? <nav className={styles.childTrail} aria-label={t('records.association.trail')}>
          <button type="button" onClick={() => setChildPath([])}>{selected.session.title || t('records.page.untitled')}</button>
          {openedTrail.map((node, index) => {
            const title = childTitle(node.name, t('records.association.unnamed'));
            const last = index === openedTrail.length - 1;
            return <span key={node.key}>
              <span aria-hidden="true">/</span>
              {last ? <span aria-current="page">{title}</span> : <button type="button" onClick={() => setChildPath(childPath.slice(0, index + 1))}>{title}</button>}
            </span>;
          })}
        </nav> : null}
        <div className={styles.detailHead}>
          <h2 title={openedChild ? childTitle(openedChild.name, t('records.association.unnamed')) : selected.session.title}>{openedChild ? childTitle(openedChild.name, t('records.association.unnamed')) : (selected.session.title || t('records.page.untitled'))}</h2>
          {remoteTargetId === 'local' && !openedChild && <button type="button" className={styles.favoriteBtn} disabled={favoriteBusy} data-active={selected.session.favorite || undefined} aria-pressed={selected.session.favorite} onClick={() => void favorite()} aria-label={selected.session.favorite ? t('records.page.unfavoriteAria') : t('records.page.favoriteAria')}>{selected.session.favorite ? t('records.page.favoritedStar') : t('records.page.favoriteStar')}</button>}
        </div>
        <div className={styles.detailMeta}>
          <span className={styles.toolTag}><ToolIcon toolId={selected.session.toolId} size={15} /><span>{toolName(selected.session.toolId)}</span></span>
          <span className={styles.modelBadge} title={selected.session.model ?? t('records.page.modelUnknown')}>{selected.session.model ?? t('records.page.modelUnknown')}</span>
          {!openedChild && selected.session.nativeId && <button
            type="button"
            className={styles.nativeIdChip}
            data-native-id-copy=""
            data-native-id={selected.session.nativeId}
            data-copied={nativeIdCopied > 0 || undefined}
            title={`${selected.session.nativeId} · ${t('records.page.copyNativeId')}`}
            aria-label={`${t('records.page.copyNativeId')}: ${selected.session.nativeId}`}
            onClick={() => void copyNativeId()}
          >
            <Icon name={nativeIdCopied > 0 ? 'check' : 'copy'} size={12} />
            <span className={styles.nativeIdLabel}>{t('records.page.nativeIdLabel')}</span>
            <code className={styles.nativeIdValue}>{nativeIdCopied > 0 ? t('records.page.nativeIdCopied') : selected.session.nativeId}</code>
          </button>}
          {!openedChild && (selected.session.cwd ? <button type="button" className={styles.cwdChip} data-copied={cwdCopied > 0 || undefined} data-missing={originalCwdMissing || undefined} title={`${displayPath(selected.session.cwd)} · ${t('records.page.copyPath')}`} onClick={() => void writeClipboard(displayPath(selected.session.cwd!)).then((ok) => { if (ok) setCwdCopied((value) => value + 1); })}><Icon name={cwdCopied > 0 ? 'check' : 'folder'} size={13} /><span>{cwdCopied > 0 ? t('records.page.pathCopied') : (projects.find((item) => item.id === selected.session.projectId)?.name ?? selected.session.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? t('records.page.cwdUnknown'))}</span>{originalCwdMissing && <Badge tone="warning">{t('records.page.missingDirTag')}</Badge>}</button> : <span><Icon name="folder" size={13} />{projects.find((item) => item.id === selected.session.projectId)?.name ?? t('records.page.cwdUnknown')}</span>)}
          {!openedChild && <time title={day(selected.session.updatedAt)}>{t('records.page.updated', { time: compactDay(selected.session.updatedAt) })}</time>}
        </div>
        {!openedChild && !listError && activeFilters.length > 0 && <p className={styles.detailScope}><Icon name="sliders" size={14} /><span>{t('records.page.readerScope', { count: sessions.length, total: Math.max(unfilteredTotal, sessions.length) })}</span><button type="button" onClick={clearAllFilters}>{t('records.page.clearAll')}</button></p>}
        {!openedChild && (selected.session.partial || selected.session.stale) && <p className={styles.caveat}>{t('records.page.partialCaveat')}</p>}
        {!openedChild && canRecoverMissingDir && <div className={styles.missingDirPanel} data-missing-dir-recovery="" role="region" aria-label={t('records.page.missingDirTag')}>
          <p className={styles.missingDirMessage}>
            {originalCwdMissing && (activeDirectoryOverride || selected.effectiveCwd)
              ? t('records.page.usingRecoveryDir', { path: displayPath((activeDirectoryOverride ?? selected.effectiveCwd)!) })
              : originalCwdMissing
                ? t('records.page.originalDirMissing', { path: displayPath(selected.session.cwd ?? '') })
                : t('records.page.noDirMissing')}
          </p>
          <div className={styles.missingDirActions}>
            <Button
              size="sm"
              variant={readyCommand ? 'secondary' : 'primary'}
              data-missing-dir-pick=""
              disabled={busy || !!recoveryAction}
              icon={<Icon name="folder" size={14} />}
              onClick={() => void pickDirectoryAndResume()}
            >
              {recoveryAction === 'pick' ? t('records.page.pickingDir') : t('records.page.pickRecoveryDir')}
            </Button>
            {originalCwdMissing && selected.session.cwd && <Button
              size="sm"
              variant="secondary"
              data-missing-dir-recreate=""
              disabled={busy || !!recoveryAction}
              icon={<Icon name="refresh" size={14} />}
              onClick={() => void recreateOriginalDirectoryAndResume()}
            >
              {recoveryAction === 'recreate' ? t('records.page.recreatingDir') : t('records.page.recreateOriginalDir')}
            </Button>}
            {selected.session.nativeId && <Button
              size="sm"
              variant="ghost"
              data-missing-dir-copy-id=""
              icon={<Icon name={nativeIdCopied > 0 ? 'check' : 'copy'} size={14} />}
              onClick={() => void copyNativeId()}
            >
              {nativeIdCopied > 0 ? t('records.page.nativeIdCopied') : t('records.page.copyNativeId')}
            </Button>}
          </div>
        </div>}
        {!openedChild && shownRecoveryError && <p className={styles.missingDirError} role="alert" data-missing-dir-error="">{shownRecoveryError}</p>}
        {openedChild ? <div className={styles.resume}><Button size="sm" onClick={() => setChildPath((path) => path.slice(0, -1))}>{t('records.association.back')}</Button></div> : <>{remoteTargetId !== 'local' && selected.session.cwd ? <p className={styles.fullPath}>{displayPath(selected.session.cwd)}</p> : null}<div className={styles.resume}>
          {readyCommand && <Button variant="primary" size="sm" data-resume-interaction={resumeAsConversation ? 'acp' : 'terminal'} icon={<Icon name={resumeAsConversation ? 'sparkle' : resumeInWorkbench ? 'terminal' : 'tool'} size={14} />} disabled={busy} onClick={() => void resume()}>{busy ? t(resumeAsConversation ? 'records.page.resumingConversation' : resumeInWorkbench ? 'records.page.resumingWorkbench' : 'records.page.resuming') : t(resumeAsConversation ? 'records.page.resumeConversation' : resumeInWorkbench ? 'records.page.resumeWorkbench' : 'records.page.resume')}{mode === 'yolo' && ' · YOLO'}</Button>}
          <details className={styles.moreActions} ref={actionsRef} key={selected.session.id}><summary>{t('records.page.options')}</summary><div className={styles.actionPanel} role="region" aria-label={t('records.page.options')}>
            <div className={styles.actionGroup}>
              <span className={styles.actionGroupLabel}>{t('records.page.optionsResumeGroup')}</span>
              <div className={styles.resumeBar}><label>{t('records.page.resumeMode')} <select aria-label={t('records.page.resumeMode')} value={mode} onChange={(event) => setMode(event.target.value as 'normal' | 'yolo')}><option value="normal">{t('settings.terminal.modeNormal')}</option>{yolo && <option value="yolo">{t('settings.terminal.modeYolo')}</option>}</select></label>{readyCommand && <Button size="sm" aria-label={t('records.page.copyCommand')} data-copied={copied || undefined} icon={<Icon name={copied ? 'check' : 'copy'} size={14} />} onClick={() => void copy()}>{copied ? t('home.launcher.copied') : t('records.page.copyCommand')}</Button>}</div>
              {readyCommand && resumeAsConversation && <div className={styles.actions}><Button size="sm" disabled={busy} title={t('records.page.resumeInTerminalHint')} icon={<Icon name="terminal" size={14} />} onClick={() => { if (actionsRef.current) actionsRef.current.open = false; void resume('terminal'); }}>{t('records.page.resumeInTerminal')}</Button></div>}
              {readyCommand && <details className={styles.commandDetails} ref={commandRef}><summary>{t('records.page.viewCommand')}</summary><pre aria-label={t('records.page.commandAria')} title={readyCommand}>{readyCommand}</pre></details>}
            </div>
            {/* Export and project linking read the local index; a remote record only resumes. */}
            {remoteTargetId === 'local' && <div className={styles.actionGroup}>
              <span className={styles.actionGroupLabel}>{t('records.page.optionsExportGroup')}</span>
              <div className={styles.actions}><Button size="sm" onClick={() => void exportSession('markdown')}>{t('records.page.exportMarkdown')}</Button><Button size="sm" onClick={() => void exportSession('json')}>{t('records.page.exportJson')}</Button></div>
              <label className={styles.projectLink}>{t('records.page.linkProject')}<select aria-label={t('records.page.linkProjectAria')} value={selected.session.projectId ?? ''} onChange={(event) => void assignProject(event.target.value)}><option value="">{t('records.page.useOriginalDir')}</option>{projects.map((item) => <option key={item.id} value={item.id}>{item.name}{item.available ? '' : t('records.page.staleDirSuffix')}</option>)}</select></label>
            </div>}
            {(selected.session.nativeId || selected.session.cwd) && <div className={styles.actionGroup}>
              <span className={styles.actionGroupLabel}>{t('records.page.optionsMetaGroup')}</span>
              {selected.session.nativeId && <p className={styles.fullPath} data-native-id-full="">{t('records.page.nativeIdLabel')}: <code>{selected.session.nativeId}</code></p>}
              {selected.session.cwd && <p className={styles.fullPath}>{displayPath(selected.session.cwd)}</p>}
            </div>}
          </div></details>
          {!readyCommand && <p className={styles.resumeStatus}>{shownResumeError || t('records.page.checkingResume')}</p>}
          {selected.resumeReason && remoteTargetId === 'local' && <Button size="sm" onClick={onOpenProjects}>{t('records.page.relinkProject')}</Button>}
        </div></>}
        </div>
        {!openedChild && selected.totals && <NativeUsageSummary totals={selected.totals} />}
        {openedChild && !openedChild.readable ? <>{detailNotice}<div className={styles.empty} role="status"><Icon name="records" size={24} /><h3>{t('records.association.unreadable')}</h3></div></> : readerDetail && <SessionReader key={`${selected.session.id}:${childPath.join('\u001f')}`} detail={readerDetail} toolName={toolName(selected.session.toolId)} children={selectedFacet?.state === 'available' ? (openedChild ? openedChild.children : selected.children) : undefined} onOpenChild={openChild} context={readerContext} onContextChange={saveReading} notice={detailNotice} />}
      </> : detailError ? <div className={styles.empty} role="alert"><Icon name="alert" size={24} /><h3>{t('records.page.openFailed')}</h3><p>{detailError}</p><Button size="sm" onClick={retryDetail}>{t('records.page.reloadSession')}</Button></div> : (selectedId && sessions.some((item) => item.id === selectedId)) || (remoteTargetId !== 'local' && filterLoading && !sessions.length) ? <div className={styles.detailLoading} role="status" aria-label={t('records.page.loadingSession')}><span className={styles.detailSkeleton} /><span className={styles.detailSkeleton} data-size="short" /><span className={styles.detailSkeleton} data-size="block" /></div>
      : <div className={styles.empty}><span className="empty-symbol"><Icon name="records" size={20} /></span><h3>{t('records.page.pickSessionTitle')}</h3><p>{t('records.page.pickSession')}</p></div>}</div>
    </div>
    {remoteTargetId === 'local' && <div className={styles.usagePane} id="records-usage-panel" role="tabpanel" aria-labelledby="records-usage-tab" hidden={tab !== 'usage'}><UsageDashboard search={search} onSearchChange={setSearch} favoriteOnly={favoriteOnly} onClearSearch={() => setSearch('')} onClearFavoriteOnly={() => setFavoriteOnly(false)} active={active && tab === 'usage'} tools={tools} projects={projects} prices={prices} onPricesChange={setPrices}
      scanVersion={scanVersion} scanning={scanning || backgroundScanning} lastScanAt={lastScanAt} onOpenSession={openSession} onOpenConnections={onOpenConnections} notify={notify} /></div>}
    </div>
  </section>;
}
