import { StatusBanner } from '../../components/StatusBanner';
import { useRemoteReads, RemoteReadStatus } from '../../lib/remoteReads';
import { NativeUsageSummary } from './NativeUsageSummary';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { writeClipboard } from '../../lib/clipboard';
import { useTranslation } from 'react-i18next';
import { open, save } from '@tauri-apps/plugin-dialog';
import { useHistoryIndex } from './useHistoryIndex';
import { nativeAvailable } from '../../lib/native';
import { useLaunchSettings } from '../home/useLaunchSettings';
import type { AdapterDescriptor } from '../../types/native';
import type { Project } from '../../types/launch';
import { useSessionEnvMenu } from '../../components/SessionEnvPicker';
import { extractSkippedProtectedKeys, formatSkippedProtectedKeysNotice, normalizeEnvironmentSelection } from '../../lib/envVars';
import type { BatchExportResult, HistoryDetail, HistoryFilter, HistoryPrice, HistorySession, RemoteHistorySnapshot, ScanStatus } from '../../types/history';
import { displayPath } from '../../lib/paths';
import { FilterSelect } from '../../components/FilterSelect';
import { GuideDialog } from '../../components/GuideDialog';
import { SearchField } from '../../components/SearchField';
import { MatchedText } from '../../components/MatchedText';
import { findVisit, matchSource, searchLabel, type RecordVisit } from './searchResult';
import { useHistoryPreviews } from './useHistoryPreviews';
import { ToastStack } from '../../components/Toast';
import { useToastContext, useToasts } from '../../lib/toast';
import { ToolIcon, toolOptions } from '../../components/ToolIcon';
import { Icon } from '../../components/Icon';
import { EmptyState } from '../../components/EmptyState';
import { PageHeader } from '../../components/PageHeader';
import { searchShortcutHint } from '../../lib/shortcut';
import { extractLaunchStage, extractRemoteAgentFailure, formatFailure } from '../../lib/feedback';
import { RemoteAgentRecovery, RemoteRevalidatingNotice } from '../remote/RemoteAgentRecovery';
import { cappedLaunchMode } from '../../types/launch';
import { canResumeRemoteAsConversation, failedInWorkbench, historyConversationRequest, workbenchSessionId, type WorkbenchFailure } from '../sessions/workbenchLaunch';
import { QuotaOverview, type QuotaFocus } from '../tools/QuotaOverview';
import { UsageDashboard, type UsageNotify } from './UsageDashboard';
import type { SavedAsset } from '../../lib/savedAsset';
import { PageVisibility } from '../../lib/pageVisibility';
import { SessionDistillDialog, type SessionDistillRequest } from '../sessions/SessionDistillDialog';
import { SessionReader, type ReaderTools } from './SessionReader';
import { childTitle, childTrail } from './SessionAssociation';
import { DateRangeFilter, type RangeKey } from './DateRangeFilter';
import { useDisclosure } from './useDisclosure';
import { ReadingContexts, capturePosition, readingKey, restorePosition, type ReadingSettings } from './readingContext';
import { SessionFacts, type SessionFact } from './SessionFacts';
import { SessionOutline, outlineOf } from './SessionOutline';
import { planIssue, recordIssue, type ResumeIssue } from './resumeIssue';
import { Button, FilterChip, IconButton, InlineMeta, Segmented, StatePanel, Tabs, tabPanelProps } from '../../components/ui';
import i18n from '../../i18n';
import styles from './RecordsPage.module.css';
import sideStyles from './SessionSide.module.css';

/** Reader widths from which the details and outline stand beside the text: in one column, then on both sides. */
const SIDE_WIDTH = 820;
const BOTH_SIDES_WIDTH = 1520;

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
/** Short enough for one column: under its own heading yesterday is a clock time, elsewhere the word. */
function rowTime(ms: number | null, listed: SessionGroup) {
  if (ms === null) return '—';
  const group = groupOf(ms);
  if (group === 'today' || group === 'yesterday' && listed === group) return timeOfDay(new Date(ms));
  if (group === 'yesterday') return groupLabel(group);
  const date = new Date(ms);
  return date.getFullYear() === new Date().getFullYear() ? compactDay(ms) : `${date.getFullYear()}/${date.getMonth() + 1}`;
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
const unfilteredQuery = (current: HistoryFilter) => !current.search && !current.filePath && !current.favoriteOnly && !current.toolId && !current.model && !current.projectId && current.fromMs === null && current.toMs === null;
function rangeCaption(from: string, to: string) {
  if (!from && !to) return '';
  if (from && to && from === to) return dayLabel(from);
  if (from && to) return `${dayLabel(from)} – ${dayLabel(to)}`;
  if (from) return i18n.t('records.page.captionFrom', { date: dayLabel(from) });
  return i18n.t('records.page.captionTo', { date: dayLabel(to) });
}
type ShownResume = { mode: 'normal' | 'yolo'; picked: boolean; interaction: 'acp' | 'terminal'; place: 'workbench' | 'external' | null };

export type RecordsTab = 'sessions' | 'usage' | 'quota';
export type RecordsTabIntent = { tab: RecordsTab; sessionId?: string; /** The quota to find in the 额度 tab. */ focus?: { queryId?: string | null; toolId?: string | null }; token: number };

export function RecordsPage({ active, remoteTargetId = 'local', tools, tabIntent = null, onOpenProjects, onOpenConnections, onOpenSaved, onWorkbenchSession, onWorkbenchFailure }: { onOpenSaved?: (asset: SavedAsset) => void; active: boolean; remoteTargetId?: string; tools: AdapterDescriptor[]; tabIntent?: RecordsTabIntent | null; onOpenProjects: () => void; onOpenConnections?: (toolId?: string, profileId?: string | null) => void; onWorkbenchSession?: (sessionId: string) => void; onWorkbenchFailure?: (failure: WorkbenchFailure) => void }) {
  const { t } = useTranslation();
  const remoteReads = useRemoteReads(remoteTargetId, '', active);
  const native = remoteReads.native;
  const [tab, setTab] = useState<RecordsTab>('sessions');
  /** Kept apart from the opened session, which a hidden page releases. */
  const [distill, setDistill] = useState<SessionDistillRequest | null>(null);
  const [quotaFocus, setQuotaFocus] = useState<QuotaFocus | null>(null);
  const handledTabIntent = useRef<number | null>(null);
  useEffect(() => {
    if (!active || !tabIntent || handledTabIntent.current === tabIntent.token) return;
    handledTabIntent.current = tabIntent.token;
    if (tabIntent.tab !== 'sessions' && remoteTargetId !== 'local') return;
    if (tabIntent.sessionId) {
      openSession(tabIntent.sessionId);
      return;
    }
    if (tabIntent.tab === 'quota') setQuotaFocus(tabIntent.focus ? { ...tabIntent.focus, token: tabIntent.token } : null);
    setTab(tabIntent.tab);
  }, [active, tabIntent?.tab, tabIntent?.sessionId, tabIntent?.token, remoteTargetId]);
  // Find, reading options and place per conversation. The page owns them so a hidden page
  // can release the transcript and still return the reader to where it was.
  const readingContexts = useRef(new ReadingContexts());
  const activeRef = useRef(active); activeRef.current = active;
  const tabRef = useRef(tab); tabRef.current = tab;
  const [search, setSearch] = useState('');
  const queryInput = useRef<HTMLInputElement>(null);
  const pendingQueryKey = useRef<{ key: string; action: 'ArrowDown' | 'ArrowUp' | 'Enter' } | null>(null);
  const [visit, setVisit] = useState<RecordVisit | null>(null);
  const visitSequence = useRef(0);
  const searchReading = useRef(new ReadingContexts());
  const [toolId, setToolId] = useState('');
  const [model, setModel] = useState('');
  const [projectId, setProjectId] = useState('');
  const [rangeKey, setRangeKey] = useState<RangeKey>('all');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [filePath, setFilePath] = useState('');
  const [sort, setSort] = useState('recent');
  const prevSearchNonEmpty = useRef(false);
  const [moreFilters, setMoreFilters] = useState(false);
  const [batchMode, setBatchMode] = useState(false);
  const [batchSelected, setBatchSelected] = useState<Record<string, true>>({});
  const [batchDialogOpen, setBatchDialogOpen] = useState(false);
  const [batchFormat, setBatchFormat] = useState<'markdown' | 'json'>('markdown');
  const [batchOutputMode, setBatchOutputMode] = useState<'file' | 'directory'>('file');
  const [batchExporting, setBatchExporting] = useState(false);
  const [batchResult, setBatchResult] = useState<BatchExportResult | null>(null);
  const [usageActions, setUsageActions] = useState<HTMLDivElement | null>(null);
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
  const resumeEnv = useSessionEnvMenu(JSON.stringify([remoteTargetId, remoteReads.identity, selectedId]));
  const [resumeCommand, setResumeCommand] = useState<{ key: string; text: string } | null>(null);
  const [resumeError, setResumeError] = useState<{ key: string; issue: ResumeIssue } | null>(null);
  const [resumeRetry, setResumeRetry] = useState(0);
  const [resumeChecking, setResumeChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  // Resume follows the terminal chosen in Settings; the button names that place instead of
  // always promising an external terminal. Unknown settings keep the external wording.
  const { settings: launchSettings, unread: launchSettingsUnread, reading: launchSettingsReading, ready: launchSettingsReady } = useLaunchSettings(active);
  const resumeTarget: 'workbench' | 'external' = launchSettings?.selected === 'workbench' ? 'workbench' : 'external';
  // Resuming starts from the CLI default mode, like 恢复指定会话 on the home page.
  const defaultMode: 'normal' | 'yolo' = launchSettings?.cliMode === 'yolo' ? 'yolo' : 'normal';
  // The stored interaction: with conversations preferred, a resume the CLI's ACP entry can
  // load continues as a conversation instead of a terminal.
  const interactionPreference = launchSettings;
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
    setBatchMode(false);
    setBatchSelected({});
    setBatchDialogOpen(false);
    setBatchResult(null);
    if (remoteTargetId !== 'local') {
      // Do not leave the previous local scan summary visible for one render
      // after switching hosts.
      setSourceFailures([]); setSessions([]); setScans([]); setProjects([]); setPrices([]); setUnfilteredTotal(0); setSelectedId(null);
      setFavoriteOnly(false); setProjectId(''); setFilePath('');
      if (sort === 'relevance') setSort('recent');
      setScanMetadataReady(true);
    }
  }, [remoteTargetId, remoteReads.identity]);
  useEffect(() => {
    const hasSearch = remoteTargetId === 'local' && !!search.trim();
    if (hasSearch && !prevSearchNonEmpty.current && sort === 'recent') {
      setSort('relevance');
    } else if (!hasSearch && prevSearchNonEmpty.current && sort === 'relevance') {
      setSort('recent');
    }
    prevSearchNonEmpty.current = hasSearch;
  }, [search, remoteTargetId, sort]);
  const dates = useMemo(() => rangeDates(rangeKey, customFrom, customTo), [rangeKey, customFrom, customTo]);
  const toolKey = tools.map((item) => item.id).join('|');
  const filter = useMemo<HistoryFilter>(() => ({
    toolId: toolId || null, model: model.trim() || null, projectId: projectId || null,
    search: search.trim() || null, fromMs: dates.from ? new Date(`${dates.from}T00:00:00`).getTime() : null,
    toMs: dates.to ? (() => { const next = new Date(`${dates.to}T00:00:00`); next.setDate(next.getDate() + 1); return next.getTime(); })() : null,
    favoriteOnly, tools: toolKey ? toolKey.split('|') : null,
    filePath: remoteTargetId === 'local' ? (filePath.trim() || null) : null,
    sortBy: remoteTargetId === 'local' && search.trim() && sort === 'relevance' ? 'relevance' : 'recent',
  }), [toolId, model, projectId, search, dates, favoriteOnly, toolKey, remoteTargetId, filePath, sort]);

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
          requestAnimationFrame(() => sessionList.current?.querySelector<HTMLButtonElement>(`[data-session-id="${CSS.escape(pending)}"]`)?.scrollIntoView({ block: 'nearest' }));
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
        requestAnimationFrame(() => sessionList.current?.querySelector<HTMLButtonElement>(`[data-session-id="${CSS.escape(pending)}"]`)?.scrollIntoView({ block: 'nearest' }));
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
  // A jump from the result list has a temporary reading position. Closing Find or clearing
  // the list query returns to the conversation's original place and its own reading settings.
  const visitIndex = useMemo(() => visit && readerDetail && !childPath.length && visit.id === readerDetail.session.id
    && remoteTargetId === 'local' && visit.query === search.trim() ? findVisit(readerDetail.messages, visit) : -1,
  [visit, readerDetail, childPath, remoteTargetId, search]);
  const visiting = visitIndex >= 0 ? visit : null;
  const contexts = visiting ? searchReading.current : readingContexts.current;
  const readerKey = readerDetail && !(openedChild && !openedChild.readable)
    ? readingKey(remoteTargetId, readerDetail.session.id, visiting ? ['search', String(visiting.token)] : childPath) : '';
  useEffect(() => {
    if (visit && (visit.id !== selectedId || visit.query !== search.trim() || remoteTargetId !== 'local')) setVisit(null);
  }, [selectedId, search, remoteTargetId, visit]);
  function finishVisit() {
    setVisit(null);
    requestAnimationFrame(() => detailRef.current?.querySelector<HTMLButtonElement>('[data-reader-find]')?.focus({ preventScroll: true }));
  }
  // Read once per opened conversation: the reader only consumes it on mount, and a fresh
  // object on every save would re-render the whole transcript.
  const readerContext = useMemo(() => readerKey ? contexts.get(readerKey) : undefined, [readerKey, contexts]);
  const saveReading = useCallback((settings: ReadingSettings) => { if (readerKey) contexts.update(readerKey, settings); }, [readerKey, contexts]);
  const yolo = tools.find((item) => item.id === selected?.session.toolId)?.yoloAvailable ?? false;
  const originalCwdMissing = remoteTargetId === 'local' && !!selected?.originalCwdMissing;
  const activeDirectoryOverride = selected && directoryOverride?.sessionId === selected.session.id ? directoryOverride.path : null;
  const effectiveRecoveryDir = activeDirectoryOverride ?? selected?.effectiveCwd ?? (!originalCwdMissing ? selected?.session.cwd : null) ?? null;
  const canPlanResume = !!selected && (!selected.resumeReason || !!activeDirectoryOverride);
  const canRecoverMissingDir = remoteTargetId === 'local' && !!selected && !!selected.session.nativeId && !selected.session.stale && (originalCwdMissing || (!!selected.resumeReason && !effectiveRecoveryDir));
  const shownRecoveryError = selected && recoveryError?.sessionId === selected.session.id ? recoveryError.text : '';
  const resumeKeyFor = (launched: 'normal' | 'yolo') => selected ? JSON.stringify([selected.session.id, selected.session.updatedAt, selected.session.projectId,
    selected.session.cwd, selected.effectiveCwd ?? null, selected.originalCwdMissing ?? false, activeDirectoryOverride, selected.resumeReason, launched, yolo]) : '';
  const resumeKey = resumeKeyFor(mode);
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
  // The missing-directory panel already states the reason next to its own actions.
  const resumeIssue = !selected || readyCommand ? null
    : resumeError?.key === resumeKey ? resumeError.issue
    : canPlanResume || canRecoverMissingDir ? null : recordIssue(selected);
  const selectedSessionId = selected?.session.id;
  // Another session starts from the default, and an untouched mode follows it. The user's own pick for this
  // session stays, also when the settings arrive or change afterwards.
  const pickedMode = useRef<{ sessionId: string; mode: 'normal' | 'yolo' } | null>(null);
  const modeBasis = useRef('');
  useEffect(() => {
    if (!selectedSessionId) return;
    const basis = JSON.stringify([selectedSessionId, defaultMode, yolo]);
    if (modeBasis.current === basis) return;
    modeBasis.current = basis;
    if (pickedMode.current?.sessionId === selectedSessionId && (pickedMode.current.mode === 'normal' || yolo)) return;
    pickedMode.current = null;
    setMode(defaultMode === 'yolo' && yolo ? 'yolo' : 'normal');
  }, [selectedSessionId, defaultMode, yolo]);
  useEffect(() => { if (selected && !yolo && mode === 'yolo') setMode('normal'); }, [selected, yolo, mode]);
  useEffect(() => {
    const planning = !!selected && canPlanResume && nativeAvailable && (mode !== 'yolo' || yolo);
    setResumeCommand(null);
    // Checking the same record again keeps its notice, and the focus in it, until the answer is known.
    setResumeError((current) => planning && current?.key === resumeKey ? current : null);
    setResumeChecking(planning);
    if (!selected || !planning) return;
    let live = true;
    // A remote record resumes on its own host; the remote planner names what runs there.
    const planned = remoteTargetId === 'local'
      ? native.copyHistoryResumeCommand(selected.session.id, mode, activeDirectoryOverride)
      : native.copyRemoteHistoryResumeCommand(remoteTargetId, selected.session.id, mode);
    void planned.then((text) => { if (live) { setResumeCommand({ key: resumeKey, text }); setResumeError(null); setResumeChecking(false); } })
      .catch((value) => { if (live) { setResumeCommand(null); setResumeChecking(false); setResumeError({ key: resumeKey, issue: planIssue(value, t('records.page.operationFailed')) }); if (extractRemoteAgentFailure(value)) setRemoteAgentError(value); } });
    return () => { live = false; };
  }, [resumeKey, resumeRetry]);
  // The button that asked for the check goes away with its notice, so the focus moves to what replaced it.
  const checkFocus = useRef(false);
  useLayoutEffect(() => {
    if (resumeChecking || !checkFocus.current) return;
    checkFocus.current = false;
    if (document.activeElement && document.activeElement !== document.body) return;
    detailRef.current?.querySelector<HTMLElement>('[data-resume-exit], [data-resume-interaction]')?.focus({ preventScroll: true });
  }, [resumeChecking]);
  function checkResume(button: HTMLButtonElement) {
    if (resumeChecking) return;
    checkFocus.current = document.activeElement === button;
    setResumeChecking(true);
    setResumeRetry((value) => value + 1);
  }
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

  const { progress: ftsBackfill, busy: changingIndex, toggle: toggleIndex } = useHistoryIndex(
    active && nativeAvailable && remoteTargetId === 'local' && initialListSettled,
    scanVersion,
    () => {
      const current = filterRef.current;
      if (current.search || current.filePath) void load(current);
    },
    showError,
  );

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

  function showRecoveryFailure(session: HistorySession, value: unknown) {
    const detailText = formatFailure(value, t('records.page.operationFailed'), recordNext());
    const keepIdText = session.nativeId
      ? ` ${t('records.page.recoveryFailedKeepId', { id: session.nativeId })}`
      : '';
    setRecoveryError({ sessionId: session.id, text: `${detailText}${keepIdText}` });
    showError(value);
  }

  async function pickDirectoryAndResume() {
    if (!selected || remoteTargetId !== 'local' || recoveryAction || launchSettingsReading) return;
    const shown = shownResume();
    await startOnce(async () => {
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
      try {
        await continueSession({ ...selected.session, effectiveCwd: selected.effectiveCwd }, {
          shown,
          directoryOverride: chosen,
          onFailure: (value) => { showRecoveryFailure(selected.session, value); return true; },
        });
      } finally { setRecoveryAction(''); }
    });
  }

  async function recreateOriginalDirectoryAndResume() {
    if (!selected || remoteTargetId !== 'local' || !selected.session.cwd || recoveryAction || launchSettingsReading) return;
    const shown = shownResume();
    await startOnce(async () => {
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
        await continueSession({ ...updated.session, effectiveCwd: updated.effectiveCwd }, {
          shown,
          requested: t('records.page.recreateSuccess'),
          onFailure: (value) => { showRecoveryFailure(selected.session, value); return true; },
        });
      } catch (value) {
        showRecoveryFailure(selected.session, value);
      } finally { setRecoveryAction(''); }
    });
  }

  async function copy() {
    if (!readyCommand) return;
    toasts.clear();
    try { if (!await writeClipboard(readyCommand)) throw new Error('clipboard'); showNotice(copiedCommandText()); setCopyFlash((value) => value + 1); }
    catch { setCopyFlash(0); if (commandRef.current) commandRef.current.open = true; showError(t('records.page.copyFailed')); }
  }

  /** One launch at a time, also for two clicks before the page can draw the first one. */
  const resumePending = useRef(false);
  async function startOnce(run: () => Promise<void>) {
    if (busy || resumePending.current) return;
    resumePending.current = true;
    try { await run(); } finally { resumePending.current = false; setBusy(false); }
  }
  /** What the open record says about its launch right now. A launch does no more than this and goes where this says. */
  function shownResume(interaction: 'preferred' | 'terminal' = 'preferred'): ShownResume {
    const conversation = interaction === 'preferred' && (resumeAsConversation || !!selected && remoteTargetId === 'local'
      && !!historyConversationRequest(selectedDescriptor, interactionPreference, { ...selected.session, effectiveCwd: selected.effectiveCwd }, mode, activeDirectoryOverride));
    return {
      mode,
      picked: !!selected && pickedMode.current?.sessionId === selected.session.id,
      interaction: conversation ? 'acp' : 'terminal',
      // Unread settings and the plain terminal action name no place.
      place: conversation || interaction === 'terminal' || !launchSettings || selectedDescriptor?.launchForm === 'desktop' ? null : resumeTarget,
    };
  }
  /**
   * Continues a record from the list or from its detail. The launch waits for the settings that are being read.
   * `shown` comes from the detail, which names the mode and the place; the list names neither and follows the settings.
   */
  async function continueSession(item: HistorySession & { effectiveCwd?: string | null }, options: {
    shown?: ShownResume;
    directoryOverride?: string | null;
    /** Said when an external terminal was asked to resume. */
    requested?: string;
    /** Returns whether it has reported the failure. */
    onFailure?: (value: unknown, mode: 'normal' | 'yolo', remote: boolean) => boolean;
  } = {}) {
    const { shown, directoryOverride: override = null, requested = t('records.page.resumeRequested'), onFailure } = options;
    const descriptor = tools.find((candidate) => candidate.id === item.toolId);
    setBusy(true); toasts.clear();
    const { settings, unread } = await launchSettingsReady();
    const latestMode = settings?.cliMode === 'yolo' ? 'yolo' : 'normal';
    const wantedMode = !shown ? latestMode : shown.picked ? shown.mode : cappedLaunchMode(shown.mode, latestMode);
    const sessionMode = wantedMode === 'yolo' && descriptor?.yoloAvailable ? 'yolo' : 'normal';
    const route = shown ? { interaction: shown.interaction } : settings;
    // A list shortcut can target a different record from the one open in the reader.
    const environment = item.id === selectedId ? normalizeEnvironmentSelection(resumeEnv.value) : undefined;
    const baseRequest = remoteTargetId === 'local'
      ? historyConversationRequest(descriptor, route, item, sessionMode, override)
      : null;
    const request = baseRequest ? { ...baseRequest, ...(environment ? { environment } : {}) } : null;
    // A remote record continues on its own host, in the directory it ran in.
    const remote = !request && remoteTargetId !== 'local';
    const remoteInteraction: 'acp' | 'terminal' = remote && canResumeRemoteAsConversation(descriptor, route, item, sessionMode) ? 'acp' : 'terminal';
    // The stored terminal decides where a terminal opens. When it is no longer the one on the button, nothing
    // starts: the button now names the new place and the next click means it.
    const place = settings?.selected === 'workbench' ? 'workbench' : 'external';
    if (shown?.place && settings && shown.place !== place) {
      toasts.showWarning(t(place === 'workbench' ? 'records.page.placeNowWorkbench' : 'records.page.placeNowExternal'));
      return;
    }
    const unreadNote = unread ? t(sessionMode === 'yolo' ? 'home.launcher.settingsUnreadModeYolo' : 'home.launcher.settingsUnreadMode') : '';
    try {
      const result = request ? await native.launchCli(request)
        : remote ? await native.resumeRemoteHistorySession(remoteTargetId, item.id, sessionMode, remoteInteraction, environment)
        : await native.resumeHistorySession(item.id, sessionMode, override, undefined, environment);
      const skippedKeys = extractSkippedProtectedKeys(result.envSummary);
      if (item.id === selectedId) resumeEnv.noteSkipped(skippedKeys);
      const skippedNotice = formatSkippedProtectedKeysNotice(result.envSummary, t);
      const opened = workbenchSessionId(result);
      if (opened) {
        // The workbench reports a local launch itself; a remote one says here when it had to add a project.
        const warnings = [...(remote ? result.warnings ?? [] : []), ...(skippedNotice ? [skippedNotice] : [])];
        if (unreadNote || skippedNotice) toasts.showWarning([unreadNote, ...warnings].filter(Boolean).join('\n'));
        else if (warnings.length) showNotice(warnings.join('\n'));
        onWorkbenchSession?.(opened);
        return;
      }
      const warningParts = [unreadNote, skippedNotice].filter(Boolean);
      if (warningParts.length) toasts.showWarning([requested, ...warningParts].join(' '));
      else showNotice(requested);
    } catch (value) {
      if (onFailure?.(value, sessionMode, remote)) return;
      const desktop = descriptor?.launchForm === 'desktop';
      if (request && onWorkbenchFailure) {
        onWorkbenchFailure({ detail: formatFailure(value, t('records.page.operationFailed'), t('records.page.resumeConversationNext')), retry: { kind: 'launch', request } });
        return;
      }
      if (remote && remoteInteraction === 'acp' && onWorkbenchFailure) {
        onWorkbenchFailure({ detail: formatFailure(value, t('records.page.operationFailed'), t('records.page.resumeConversationNext')), retry: { kind: 'resume', id: item.id, mode: sessionMode, targetId: remoteTargetId, interaction: 'acp', ...(environment ? { environment } : {}) } });
        return;
      }
      if (await failedInWorkbench(desktop)) {
        onWorkbenchFailure?.({ detail: formatFailure(value, t('records.page.operationFailed'), recordNext()), retry: { kind: 'resume', id: item.id, mode: sessionMode, targetId: remote ? remoteTargetId : undefined, interaction: remote ? remoteInteraction : undefined, directoryOverride: override ?? undefined, ...(environment ? { environment } : {}) } });
        return;
      }
      showError(value);
    }
  }

  async function resume(interaction: 'preferred' | 'terminal' = 'preferred') {
    if (!selected || !readyCommand || launchSettingsReading) return;
    const shown = shownResume(interaction);
    await startOnce(async () => {
      setRecoveryError(null);
      await continueSession({ ...selected.session, effectiveCwd: selected.effectiveCwd }, {
        shown,
        directoryOverride: activeDirectoryOverride,
        // The directory was there when the record was opened; its way out belongs beside the action again.
        onFailure: (value, launched, remote) => {
          if (remote || extractLaunchStage(value) !== 'project_directory') return false;
          setResumeCommand(null);
          setResumeError({ key: resumeKeyFor(launched), issue: planIssue(value, t('records.page.operationFailed')) });
          return true;
        },
      });
    });
  }

  function canQuickResume(item: HistorySession) {
    if (item.stale || !item.nativeId) return false;
    const descriptor = tools.find((candidate) => candidate.id === item.toolId);
    return descriptor?.resume?.state !== 'unsupported';
  }

  async function quickResumeSession(item: HistorySession) {
    if (canQuickResume(item)) await startOnce(() => continueSession(item));
  }

  function focusSession(next: HistorySession | undefined) {
    if (!next) return;
    const index = orderedSessions.findIndex((item) => item.id === next.id);
    setVisibleSessionCount((count) => Math.max(count, index + 1));
    setSelectedId(next.id);
    requestAnimationFrame(() => {
      const target = sessionList.current?.querySelector<HTMLButtonElement>(`[data-session-id="${CSS.escape(next.id)}"]`);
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

  const batchSelectedIds = useMemo(() => Object.keys(batchSelected), [batchSelected]);
  function toggleBatchMode() {
    setBatchMode((prev) => {
      if (prev) setBatchSelected({});
      return !prev;
    });
  }
  function toggleBatchItem(id: string) {
    setBatchSelected((prev) => {
      const next = { ...prev };
      if (next[id]) delete next[id];
      else next[id] = true;
      return next;
    });
  }
  function selectAllVisibleBatch() {
    const next: Record<string, true> = { ...batchSelected };
    for (const item of orderedSessions.slice(0, 200)) next[item.id] = true;
    setBatchSelected(next);
  }
  async function runBatchExport() {
    if (batchExporting || batchSelectedIds.length === 0) return;
    setBatchExporting(true);
    setBatchResult(null);
    try {
      const stamp = isoDay(new Date());
      const destination = batchOutputMode === 'directory'
        ? await open({ directory: true, multiple: false, title: t('records.page.batchExportTitle', { count: batchSelectedIds.length }) })
        : await save({
          title: t('records.page.batchExportTitle', { count: batchSelectedIds.length }),
          defaultPath: `cliora-sessions-${stamp}.${batchFormat === 'json' ? 'json' : 'md'}`,
          filters: [{ name: batchFormat === 'json' ? 'JSON' : 'Markdown', extensions: [batchFormat === 'json' ? 'json' : 'md'] }],
        });
      if (typeof destination !== 'string' || !destination.trim()) return;
      toasts.clear();
      const result = await native.exportHistorySessionsBatch(batchSelectedIds, batchFormat, destination);
      if (result.skipped.length > 0) {
        setBatchResult(result);
      } else {
        setBatchDialogOpen(false);
        setBatchMode(false);
        setBatchSelected({});
      }
      showNotice(t('records.page.batchExportDone', {
        exported: result.exportedCount,
        requested: result.requestedCount,
        path: result.destination,
      }), true);
    } catch (value) {
      showError(value);
    } finally {
      setBatchExporting(false);
    }
  }

  const toolName = (id: string) => tools.find((item) => item.id === id)?.name ?? id;
  // The lazy page replaces a placeholder whose heading held the focus; take it over instead of leaving it on the body.
  const headingRef = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (activeRef.current && (!document.activeElement || document.activeElement === document.body)) headingRef.current?.focus({ preventScroll: true });
  }, []);
  const [readerWidth, setReaderWidth] = useState(0);
  const measureReader = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    // A hidden page measures 0; keep the last layout so returning does not rebuild it.
    const measure = () => { if (node.clientWidth) setReaderWidth(node.clientWidth); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const sides = readerWidth >= BOTH_SIDES_WIDTH ? 'both' : readerWidth >= SIDE_WIDTH ? 'one' : 'none';
  const [sideTab, setSideTab] = useState<'outline' | 'facts'>('outline');
  const [activeOutline, setActiveOutline] = useState<{ key: string; id: string | null }>({ key: '', id: null });
  const jumpToMessage = useRef<((id: string) => void) | null>(null);
  const pickQuestion = useCallback((id: string) => jumpToMessage.current?.(id), []);
  const outline = useMemo(() => outlineOf(readerDetail?.messages ?? [], readerDetail?.session.toolId ?? ''),
    [readerDetail?.messages, readerDetail?.session.toolId, t]);
  const handleActiveQuestion = useCallback((id: string | null) => {
    setActiveOutline((prev) => prev.key === readerKeyRef.current && prev.id === id ? prev : { key: readerKeyRef.current, id });
  }, []);
  const detailRef = useRef<HTMLDivElement>(null);
  const commandRef = useRef<HTMLDetailsElement>(null);
  const actionsRef = useDisclosure();
  const backRef = useRef<HTMLButtonElement>(null);
  const returnToList = useRef(false);
  function selectSession(id: string) {
    setSelectedId(id); setMobileDetail(true);
  }
  // Set initial focus as the list is replaced. A delayed frame would steal it back from
  // a reader who has already opened Find or another control.
  useLayoutEffect(() => {
    if (mobileDetail && backRef.current?.offsetParent) backRef.current.focus({ preventScroll: true });
    if (!mobileDetail && returnToList.current) {
      returnToList.current = false;
      const row = selectedId && sessionList.current?.querySelector<HTMLButtonElement>(`[data-session-id="${CSS.escape(selectedId)}"]`);
      (row || queryInput.current)?.focus();
    }
  }, [mobileDetail]);
  useLayoutEffect(() => { detailRef.current?.scrollTo({ top: 0 }); }, [selectedId, childPath]);
  // Declared after the reset above so a conversation read before returns to its own place.
  const readerKeyRef = useRef('');
  // While a restored place settles (deferred Markdown, fonts), keep re-applying it instead of
  // recording the shifting layout; the reader's own scrolling ends that at once.
  const settling = useRef<(() => void) | null>(null);
  const scrollFrame = useRef(0);
  useLayoutEffect(() => {
    cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = 0;
    readerKeyRef.current = readerKey;
    settling.current?.();
    const container = detailRef.current;
    const position = readerKey ? contexts.get(readerKey)?.position : null;
    if (!readerKey || !container) return;
    if (!position) { container.scrollTop = 0; return; }
    if (position.anchorId && !container.querySelector(`[data-message-id="${CSS.escape(position.anchorId)}"]`)) {
      jumpToMessage.current?.(position.anchorId);
    } else {
      restorePosition(container, position);
    }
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
      if (position) contexts.update(key, { position });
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
    if (sort === 'relevance' && remoteTargetId === 'local' && search.trim()) {
      return [{ group: 'earlier' as SessionGroup, items: sessions }];
    }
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
  }, [sessions, sort, remoteTargetId, search]);
  const orderedSessions = useMemo(() => groupedSessions.flatMap((group) => group.items), [groupedSessions]);
  useEffect(() => { setVisibleSessionCount(80); }, [filter, sort]);
  useEffect(() => {
    const index = orderedSessions.findIndex((item) => item.id === selectedId);
    if (index >= 0) setVisibleSessionCount((count) => Math.max(count, Math.ceil((index + 1) / 80) * 80));
  }, [orderedSessions, selectedId, filter, sort]);
  const listVisible = active && tab === 'sessions';
  const sessionList = useRef<HTMLDivElement>(null);
  const listScrollTop = useRef(0);
  const filterKey = JSON.stringify(filter);
  const committedQuery = filterKey === loadedFilter.current ? search.trim() : '';
  const localQuery = listVisible && remoteTargetId === 'local' ? committedQuery : '';
  const previews = useHistoryPreviews(sessionList, localQuery, orderedSessions, visibleSessionCount);

  function openResult(item: HistorySession) {
    if (localQuery && matchSource(item, localQuery, false) !== 'id') {
      if (!visiting && selectedId === item.id && readerKey && detailRef.current && !settling.current) {
        const position = capturePosition(detailRef.current);
        if (position) readingContexts.current.update(readerKey, { position });
      }
      setVisit({ id: item.id, query: localQuery, messageId: previews.get(item.id)?.messageId, token: ++visitSequence.current });
    } else setVisit(null);
    setChildPath([]);
    selectSession(item.id);
  }
  function runQueryKey(action: 'ArrowDown' | 'ArrowUp' | 'Enter') {
    const target = action === 'ArrowUp' ? orderedSessions.at(-1) : orderedSessions[0];
    if (!target) return;
    focusSession(target);
    if (action === 'Enter') openResult(target);
  }
  useEffect(() => {
    // Pressing Enter immediately after typing must wait for this query, never open an old result.
    const pending = pendingQueryKey.current;
    if (!pending || filterLoading) return;
    if (!listVisible || listError || document.activeElement !== queryInput.current || pending.key !== filterKey) {
      pendingQueryKey.current = null;
      return;
    }
    if (loadedFilter.current !== filterKey) return;
    pendingQueryKey.current = null;
    runQueryKey(pending.action);
  }, [orderedSessions, filterKey, filterLoading, listVisible, listError]);
  useLayoutEffect(() => {
    listScrollTop.current = 0;
    if (sessionList.current) sessionList.current.scrollTop = 0;
  }, [filterKey, sort]);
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
    if (remoteTargetId === 'local' && filePath.trim()) items.push({ key: 'filePath', label: t('records.page.chipFilePath', { path: filePath.trim() }), clear: () => setFilePath('') });
    if (rangeKey !== 'all') items.push({ key: 'range', label: t('records.page.chipTime', { name: rangeKey === 'custom' ? rangeCaption(dates.from, dates.to) || t('records.page.preset.custom') : rangePresets().find((item) => item.id === rangeKey)?.label ?? rangeKey }), clear: () => setRangeKey('all') });
    return items;
  }, [toolId, tab, search, favoriteOnly, projectId, model, filePath, remoteTargetId, rangeKey, projects, dates, tools]);
  // Search and favorite show and clear themselves in the header. The others do so while the filters are
  // open and read as chips once they are closed, so every condition is on screen exactly once.
  const filterChips = moreFilters ? [] : activeFilters.filter((item) => ['tool', 'project', 'model', 'filePath', 'range'].includes(item.key));
  const filterCount = [toolId, projectId, model, remoteTargetId === 'local' && filePath.trim(), rangeKey !== 'all'].filter(Boolean).length;
  function clearAllFilters() {
    setToolId(''); setSearch(''); setFavoriteOnly(false); setProjectId(''); setModel(''); setFilePath(''); setRangeKey('all');
  }

  const notify: UsageNotify = { status: (text, protect) => showNotice(text, protect), alert: showError, readAlert: showReadError, clear: () => { toasts.clear(); } };
  function openSession(id: string) {
    const hasFilters = !!(search.trim() || filePath.trim() || favoriteOnly || toolId || model || projectId || rangeKey !== 'all');
    pendingSession.current = hasFilters || !sessions.some((item) => item.id === id) ? id : null;
    clearAllFilters();
    setChildPath([]);
    setTab('sessions');
    selectSession(id);
    requestAnimationFrame(() => sessionList.current?.querySelector<HTMLButtonElement>(`[data-session-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' }));
  }

  const availableRemoteSources = remoteTargetId !== 'local' ? remoteSnapshot.current?.availableSources : undefined;
  const unindexedTools = tools.flatMap(tool => availableRemoteSources && !availableRemoteSources.includes(tool.id)
    ? [{ ...tool, history: { state: 'unsupported' as const, reason: t('records.page.remoteHistoryUnavailable') } }]
    : tool.history.state === 'unsupported' ? [tool] : []);
  const selectedUnindexed = unindexedTools.find((tool) => tool.id === toolId) ?? null;
  const indexGap = !listError && !filterLoading && !!selectedUnindexed;
  if (!nativeAvailable) return <>{active && <PageHeader compact title={t('common.pages.records.title')} subtitle={t('common.pages.records.subtitle')} />}<EmptyState icon="records" title={t('records.page.nativeTitle')} detail={t('records.page.nativeDetail')} /></>;
  const remoteLoading = remoteTargetId !== 'local' && filterLoading;
  const reloadList = () => void (remoteTargetId === 'local' ? load(filter) : refresh());
  const listLoading = !listError && filterLoading && (!remoteSnapshot.current || remoteTargetId === 'local');
  const listState = listError ? 'error' : listLoading ? 'loading' : remoteCancelled || indexGap ? 'empty' : activeFilters.length ? 'no-results' : 'empty';
  // One way out of the filters at a time: beside the filters, or inside the state that has no rows to count.
  const clearInState = !sessions.length && listState === 'no-results';
  const clearAll = <Button variant="ghost" size="sm" className={styles.clearAll} onClick={clearAllFilters}>{t('records.page.clearAll')}</Button>;
  const listCount = filterLoading ? t('records.page.updating')
    // A failed refresh keeps the previous rows, so the count names itself as the last read
    // instead of matching them against an unfiltered number from before the filter.
    : listError && sessions.length > 0 ? t('records.page.countStale', { count: sessions.length })
    : activeFilters.length ? t('records.page.countFiltered', { filtered: sessions.length, total: Math.max(unfilteredTotal, sessions.length) })
    : initialListSettled && !remoteCancelled && !listError ? t('records.page.allSessionsCount', { count: sessions.length })
    : t('records.page.allSessions');
  const untitled = t('records.page.untitled');
  const rowIssue = (item: HistorySession) => [item.partial && t('records.page.partial'), item.stale && t('records.page.stale')].filter(Boolean).join(' · ');
  const folderName = (session: HistorySession) => projects.find((item) => item.id === session.projectId)?.name ?? session.cwd?.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
  const detailTitle = openedChild ? childTitle(openedChild.name, t('records.association.unnamed')) : selected?.session.title || untitled;
  const sessionCwd = selected?.session.cwd ?? null;
  const sessionNativeId = selected?.session.nativeId ?? null;
  const nativeIdButton = sessionNativeId && <button type="button" className={styles.metaButton} data-full="" data-native-id-copy="" data-native-id={sessionNativeId} data-copied={nativeIdCopied > 0 || undefined}
    title={`${sessionNativeId} · ${t('records.page.copyNativeId')}`} aria-label={`${t('records.page.copyNativeId')}: ${sessionNativeId}`} onClick={() => void copyNativeId()}>
    <Icon name={nativeIdCopied > 0 ? 'check' : 'copy'} size={12} /><span>{nativeIdCopied > 0 ? t('records.page.nativeIdCopied') : sessionNativeId}</span>
  </button>;
  const cwdButton = (full: boolean) => sessionCwd && <button type="button" className={styles.metaButton} data-full={full || undefined} data-copied={cwdCopied > 0 || undefined} data-missing={originalCwdMissing || undefined}
    title={`${selected && !full && folderName(selected.session) ? `${folderName(selected.session)}\n` : ''}${displayPath(sessionCwd)} · ${t('records.page.copyPath')}`} onClick={() => void writeClipboard(displayPath(sessionCwd)).then((ok) => { if (ok) setCwdCopied((value) => value + 1); })}>
    {full && <Icon name={cwdCopied > 0 ? 'check' : 'folder'} size={12} />}<span>{cwdCopied > 0 ? t('records.page.pathCopied') : full ? displayPath(sessionCwd) : selected && folderName(selected.session)}</span>
  </button>;
  const missingTag = originalCwdMissing && <span className={styles.metaWarn}>{t('records.page.missingDirTag')}</span>;
  const partialTag = selected && (selected.session.partial || selected.session.stale) && <span className={styles.metaWarn} title={t('records.page.partialCaveat')}>{t(selected.session.stale ? 'records.page.stale' : 'records.page.partial')}</span>;
  const facts: Array<SessionFact | null | undefined | false> = selected ? [
    { key: 'tool', label: t('records.facts.tool'), value: toolName(selected.session.toolId) },
    { key: 'model', label: t('records.facts.model'), value: selected.session.model ?? t('records.page.modelUnknown') },
    !!selected.session.projectId && { key: 'project', label: t('records.facts.project'), value: projects.find((item) => item.id === selected.session.projectId)?.name ?? selected.session.projectId },
    { key: 'directory', label: t('records.facts.directory'), value: sessionCwd ? cwdButton(true) : t('records.page.cwdUnknown') },
    !!sessionNativeId && { key: 'id', label: t('records.page.nativeIdLabel'), value: nativeIdButton },
    { key: 'started', label: t('records.facts.started'), value: day(selected.session.startedAt) },
    { key: 'updated', label: t('records.facts.updated'), value: day(selected.session.updatedAt) },
    { key: 'messages', label: t('records.facts.messages'), value: (selected.session.messageCount ?? 0).toLocaleString() },
    (selected.session.partial || selected.session.stale) && { key: 'state', label: t('records.facts.state'), value: t('records.page.partialCaveat'), tone: 'warning' },
  ] : [];
  const activeOutlineId = activeOutline.key === readerKey ? activeOutline.id : (outline[0]?.id ?? null);
  const outlineList = <SessionOutline key={readerKey} entries={outline} onPick={pickQuestion} activeId={activeOutlineId} />;
  const compactOutlineList = <SessionOutline key={`compact:${readerKey}`} entries={outline} activeId={activeOutlineId} compact onPick={id => {
    actionsRef.current?.querySelector('summary')?.focus({ preventScroll: true });
    closeMore();
    pickQuestion(id);
  }} />;
  const outlineSection = <nav className={sideStyles.section} data-fill="" aria-label={t('records.outline.title')}><h3>{t('records.outline.title')}<span>{outline.length.toLocaleString()}</span></h3>{outlineList}</nav>;
  const hasReader = !!readerDetail && !(openedChild && !openedChild.readable);
  const factsAttention = !!selected && !openedChild && (selected.session.partial || selected.session.stale || originalCwdMissing);
  const effectiveSideTab = !hasReader ? 'facts' : sideTab;
  // The button says what it does; where it opens is in its name for a screen reader and its tooltip, and the
  // More menu says it in words. Without the settings the place is not known, so nothing names one.
  const resumePlace = t(launchSettingsReading ? 'records.page.readingSettings' : launchSettingsUnread ? 'records.page.resumeAnyPlace' : resumeAsConversation ? 'records.page.resumeConversation' : resumeInWorkbench ? 'records.page.resumeWorkbench' : 'records.page.resume');
  const busyLabel = t(resumeAsConversation ? 'records.page.resumingConversation' : resumeInWorkbench ? 'records.page.resumingWorkbench' : 'records.page.resuming');
  // Not disabled while it checks: a disabled button would drop the keyboard focus.
  const retryButton = <Button key="retry" size="sm" data-resume-exit="retry" aria-disabled={resumeChecking || undefined}
    icon={resumeChecking ? <span className="spinner" /> : undefined} onClick={(event) => checkResume(event.currentTarget)}>{t('records.page.retryResume')}</Button>;
  const planRefused = resumeError?.key === resumeKey;
  const issueAction = resumeIssue && selected && {
    tool: onOpenConnections && <Button size="sm" data-resume-exit="tool" onClick={() => onOpenConnections(selected.session.toolId)}>{t('records.page.openTools')}</Button>,
    directory: <>
      {/* The recovery panel, when it is open, already holds both ways to another directory. */}
      {remoteTargetId === 'local' && !canRecoverMissingDir && <>
        {planRefused && <Button size="sm" data-resume-exit="pick" disabled={busy || !!recoveryAction || launchSettingsReading} title={launchSettingsReading ? t('records.page.readingSettingsHint') : undefined} icon={<Icon name="folder" size={14} />} onClick={() => void pickDirectoryAndResume()}>{recoveryAction === 'pick' ? t('records.page.pickingDir') : t('records.page.pickRecoveryDir')}</Button>}
        <Button size="sm" data-resume-exit="directory" onClick={onOpenProjects}>{t('records.page.relinkProject')}</Button>
      </>}
      {planRefused && retryButton}
    </>,
    identity: selectedDescriptor && selectedDescriptor.launchForm !== 'desktop' && <Button size="sm" data-resume-exit="identity" onClick={() => window.dispatchEvent(new CustomEvent('cliora:open-remote-session-request', { detail: { targetId: remoteTargetId, toolId: selected.session.toolId } }))}>{t('records.page.newSession')}</Button>,
    source: <Button size="sm" data-resume-exit="source" disabled={scanning || backgroundScanning || remoteLoading} onClick={() => void refresh()}>{t('records.page.refresh')}</Button>,
    remote: retryButton,
    other: retryButton,
  }[resumeIssue.kind];
  const closeMore = () => { if (actionsRef.current) actionsRef.current.open = false; };
  const resumeGroup = selected && <div className={styles.menuGroup} role="group" aria-label={t('records.page.optionsResumeGroup')}>
    <label className={styles.menuField}><Icon name="shield" size={14} /><span>{t('records.page.resumeMode')}</span><select aria-label={t('records.page.resumeMode')} value={mode} onChange={(event) => { const next = event.target.value as 'normal' | 'yolo'; pickedMode.current = { sessionId: selected.session.id, mode: next }; setMode(next); }}><option value="normal">{t('settings.terminal.modeNormal')}</option>{yolo && <option value="yolo">{t('settings.terminal.modeYolo')}</option>}</select></label>
    {canPlanResume && !resumeIssue && resumeEnv.menuItem(busy, () => {
      closeMore();
      actionsRef.current?.querySelector('summary')?.focus();
    })}
    {readyCommand && <>
      <p className={styles.menuField}><Icon name={resumeAsConversation ? 'chat' : 'terminal'} size={14} /><span>{t('records.page.resumePlaceLabel')}</span><b>{resumePlace}</b></p>
      {resumeAsConversation && <button type="button" disabled={busy} title={t('records.page.resumeInTerminalHint')} onClick={() => { closeMore(); void resume('terminal'); }}><Icon name="terminal" size={14} />{t('records.page.resumeInTerminal')}</button>}
      <button type="button" aria-label={t('records.page.copyCommand')} data-copied={copied || undefined} onClick={() => void copy()}><Icon name={copied ? 'check' : 'copy'} size={14} />{copied ? t('home.launcher.copied') : t('records.page.copyCommand')}</button>
      <details className={styles.commandDetails} ref={commandRef}><summary>{t('records.page.viewCommand')}</summary><pre aria-label={t('records.page.commandAria')} title={readyCommand}>{readyCommand}</pre></details>
    </>}
  </div>;
  // Export and project linking read the local index; a remote record only resumes.
  const recordGroup = selected && remoteTargetId === 'local' && <div className={styles.menuGroup} role="group" aria-label={t('records.page.optionsExportGroup')}>
    <label className={styles.menuField}><Icon name="link" size={14} /><span>{t('records.page.linkProject')}</span><select aria-label={t('records.page.linkProjectAria')} value={selected.session.projectId ?? ''} onChange={(event) => void assignProject(event.target.value)}><option value="">{t('records.page.useOriginalDir')}</option>{projects.map((item) => <option key={item.id} value={item.id}>{item.name}{item.available ? '' : t('records.page.staleDirSuffix')}</option>)}</select></label>
    <button type="button" onClick={() => void exportSession('markdown')}><Icon name="download" size={14} />{t('records.page.exportMarkdown')}</button>
    <button type="button" onClick={() => void exportSession('json')}><Icon name="file" size={14} />{t('records.page.exportJson')}</button>
  </div>;
  /** The reader's one bar: the record's name over one line of facts, then favorite, find, More and the way to continue. */
  const detailHead = (tools: ReaderTools | null) => selected && <div className={styles.detailHead}>
    <div className={styles.detailTitle}>
      <h2 title={detailTitle}>{detailTitle}</h2>
      <div className={styles.detailMeta} data-count={!!tools || undefined}>
        <InlineMeta items={[
          { key: 'tool', content: toolName(selected.session.toolId), keep: true },
          { key: 'model', content: <span className={styles.metaName}>{selected.session.model ?? t('records.page.modelUnknown')}</span>, title: selected.session.model ?? undefined },
          !openedChild && { key: 'place', content: cwdButton(false) || (folderName(selected.session) ?? t('records.page.cwdUnknown')), title: sessionCwd ? displayPath(sessionCwd) : undefined },
          !openedChild && { key: 'updated', content: <time>{compactDay(selected.session.updatedAt)}</time>, title: t('records.page.updated', { time: day(selected.session.updatedAt) }), keep: true },
          tools && { key: 'count', content: tools.count, keep: true },
        ]} />
        {!openedChild && missingTag}
        {!openedChild && partialTag}
      </div>
    </div>
    <div className={styles.detailActions}>
      {!openedChild && remoteTargetId === 'local' && <IconButton size="sm" variant="ghost" className={styles.favoriteBtn} disabled={favoriteBusy} data-active={selected.session.favorite || undefined} aria-pressed={selected.session.favorite} aria-label={selected.session.favorite ? t('records.page.unfavoriteAria') : t('records.page.favoriteAria')} title={selected.session.favorite ? t('records.page.unfavoriteAria') : t('records.page.favoriteAria')} icon={<Icon name="star" size={16} />} onClick={() => void favorite()} />}
      {tools?.find}
      {(tools || !openedChild) && <details className={styles.moreActions} ref={actionsRef} key={selected.session.id} data-reader-more=""><summary aria-label={t('records.page.options')} title={t('records.page.options')}><Icon name="more" size={16} /></summary><div className={styles.actionPanel} role="region" aria-label={t('records.page.options')}>
        {!openedChild && resumeGroup}
        {tools?.reading}
        {!openedChild && recordGroup}
        {!openedChild && sides === 'none' && <div className={styles.menuGroup} role="region" aria-label={t('records.facts.title')}>
          <span className={styles.menuLabel}>{t('records.facts.title')}</span>
          <SessionFacts facts={facts} />
        </div>}
      </div></details>}
      {openedChild ? <Button size="sm" onClick={() => setChildPath((path) => path.slice(0, -1))}>{t('records.association.back')}</Button>
        : canPlanResume && !resumeIssue && <>{resumeEnv.editor}<Button variant="primary" className={styles.resumeButton} data-resume-interaction={resumeAsConversation ? 'acp' : 'terminal'} disabled={busy || launchSettingsReading || !readyCommand}
          aria-label={busy || launchSettingsReading ? undefined : `${t('records.page.continueSession')}${launchSettingsUnread ? '' : ` · ${resumePlace}`}${!launchSettingsReading && mode === 'yolo' ? ' · YOLO' : ''}`}
          title={launchSettingsReading ? t('records.page.readingSettingsHint') : !readyCommand ? t('records.page.checkingResume') : launchSettingsUnread ? t('home.launcher.settingsUnreadDefault') : resumePlace} onClick={() => void resume()}>{busy ? busyLabel : launchSettingsReading ? resumePlace : t('records.page.continueSession')}{!launchSettingsReading && mode === 'yolo' && ' · YOLO'}</Button></>}
    </div>
  </div>;
  const hasIntro = !!selected && !openedChild && (canRecoverMissingDir || !!shownRecoveryError);
  const detailIntro = selected && <>
        {hasIntro && <div className={styles.detailIntro}>
        {!openedChild && canRecoverMissingDir && <div className={styles.missingDirPanel} data-missing-dir-recovery="" role="region" aria-label={t('records.page.missingDirTag')}>
          <p className={styles.missingDirMessage}>
            {originalCwdMissing && (activeDirectoryOverride || selected.effectiveCwd)
              ? t('records.page.usingRecoveryDir', { path: displayPath((activeDirectoryOverride ?? selected.effectiveCwd)!) })
              : originalCwdMissing
                ? t('records.page.originalDirMissing', { path: displayPath(selected.session.cwd ?? '') })
                : t('records.page.noDirMissing')}
          </p>
          {launchSettingsReading && <p className={styles.missingDirMessage} role="status">{t('records.page.readingSettingsHint')}</p>}
          <div className={styles.missingDirActions}>
            <Button
              size="sm"
              variant={readyCommand ? 'secondary' : 'primary'}
              data-missing-dir-pick=""
              disabled={busy || !!recoveryAction || launchSettingsReading} title={launchSettingsReading ? t('records.page.readingSettingsHint') : undefined}
              icon={<Icon name="folder" size={14} />}
              onClick={() => void pickDirectoryAndResume()}
            >
              {recoveryAction === 'pick' ? t('records.page.pickingDir') : t('records.page.pickRecoveryDir')}
            </Button>
            {originalCwdMissing && selected.session.cwd && <Button
              size="sm"
              variant="secondary"
              data-missing-dir-recreate=""
              disabled={busy || !!recoveryAction || launchSettingsReading} title={launchSettingsReading ? t('records.page.readingSettingsHint') : undefined}
              icon={<Icon name="refresh" size={14} />}
              onClick={() => void recreateOriginalDirectoryAndResume()}
            >
              {recoveryAction === 'recreate' ? t('records.page.recreatingDir') : t('records.page.recreateOriginalDir')}
            </Button>}
            {!readyCommand && <Button size="sm" variant="ghost" onClick={onOpenProjects}>{t('records.page.relinkProject')}</Button>}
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
        </div>}
        {!openedChild && selected.totals && <div className={styles.usageNote}><NativeUsageSummary totals={selected.totals} /></div>}
  </>;
  // In the bar as well: continuing can be refused while the reader is far down the conversation.
  const barNotice = <>{detailNotice}{selected && !openedChild && resumeIssue && <div className={styles.resumeIssue} data-resume-issue={resumeIssue.kind} aria-busy={resumeChecking || undefined}><Icon name="alert" size={14} /><p>{resumeIssue.text}</p>{issueAction}</div>}</>;
  const refreshing = scanning || remoteLoading;
  const header = active && <header className={`page-head ${styles.toolbar}`} data-view={tab}>
    <h1 tabIndex={-1} ref={headingRef}>{t('common.pages.records.title')}</h1>
    <Tabs variant="quiet" className={styles.tabs} label={t('records.page.typesAria')} idBase="records" value={tab} onChange={setTab} options={[
      { value: 'sessions', label: t('records.page.sessions') },
      ...(remoteTargetId === 'local' ? [{ value: 'usage' as const, label: t('records.page.usage') }, { value: 'quota' as const, label: t('records.page.quota') }] : []),
    ]} />
    {tab === 'usage' && <div className={styles.usageActions} ref={setUsageActions} />}
    {tab !== 'quota' && <IconButton size="sm" variant="ghost" className={styles.refresh} icon={<Icon name="refresh" size={16} />} loading={refreshing} disabled={backgroundScanning} title={t(refreshing ? 'records.page.refreshing' : 'records.page.refresh')} aria-label={t(remoteTargetId === 'local' ? 'records.page.refreshAria' : 'records.page.remoteRefreshAria')} onClick={() => void refresh()} />}
    {tab === 'sessions' && <>
      <SearchField className={styles.searchBox} inputRef={queryInput} label={t('records.page.searchLabel')} pageSearch title={searchShortcutHint()} value={search} onChange={value => { pendingQueryKey.current = null; setSearch(value); }} placeholder={t(remoteTargetId === 'local' ? 'records.page.searchPlaceholder' : 'records.page.remoteSearchPlaceholder')}
        onKeyDown={event => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat) return;
          const action = event.key;
          if (action !== 'Enter' && action !== 'ArrowDown' && action !== 'ArrowUp') return;
          event.preventDefault();
          if (filterLoading || loadedFilter.current !== filterKey) pendingQueryKey.current = { key: filterKey, action };
          else runQueryKey(action);
        }} />
      {remoteTargetId === 'local' && <IconButton variant="ghost" className={styles.batchToggle} data-records-batch-toggle="" data-active={batchMode || undefined} aria-pressed={batchMode} aria-label={t(batchMode ? 'records.page.batchSelectExit' : 'records.page.batchSelect')} title={t(batchMode ? 'records.page.batchSelectExit' : 'records.page.batchSelect')} icon={<Icon name="download" size={16} />} onClick={toggleBatchMode} />}
      {/* The group has no box of its own: its buttons stand beside the search, what they open below it. */}
      <div className={styles.filterBar} role="group" aria-label={t('records.page.filterBarAria')}>
        {remoteTargetId === 'local' && <IconButton variant="ghost" className={styles.favoriteBtn} data-active={favoriteOnly || undefined} aria-pressed={favoriteOnly} aria-label={t('records.page.favoriteOnly')} title={t('records.page.favoriteOnly')} icon={<Icon name="star" size={16} />} onClick={() => setFavoriteOnly((value) => !value)} />}
        <IconButton variant="ghost" className={styles.moreFilters} data-active={filterCount > 0 || undefined} aria-expanded={moreFilters} aria-controls="records-more-filters" aria-label={filterCount ? `${t('records.page.moreFilters')} ${filterCount}` : t('records.page.moreFilters')} title={t('records.page.moreFiltersHint')} icon={<Icon name="sliders" size={16} />} onClick={() => setMoreFilters((open) => !open)} />
        <div className={styles.advancedContent} id="records-more-filters" hidden={!moreFilters}>
          <FilterSelect label={t('records.page.toolFilter')} value={toolId} options={[{ value: '', label: t('records.page.allTools') }, ...toolOptions(tools)]} onChange={setToolId} />
          <DateRangeFilter value={rangeKey} customFrom={customFrom} customTo={customTo} presets={rangePresets()} onChange={setRangeKey}
            onCustomRange={(from, to) => { setCustomFrom(from); setCustomTo(to); setRangeKey('custom'); }} />
          {remoteTargetId === 'local' && <FilterSelect label={t('records.page.projectFilter')} value={projectId} options={[{ value: '', label: t('records.page.allProjects') }, { value: '__unknown__', label: t('records.page.unclassified') }, ...projects.map((item) => ({ value: item.id, label: item.name }))]} onChange={setProjectId} />}
          <FilterSelect label={t('records.page.modelFilter')} value={model} options={[{ value: '', label: t('records.page.allModels') }, { value: '__unknown__', label: t('records.page.modelUnknown') }, ...modelCatalog.map((item) => ({ value: item, label: item }))]} onChange={setModel} />
          {remoteTargetId === 'local' && <label className={styles.pathField}>
            <span>{t('records.page.filePathFilter')}</span>
            <input type="search" data-records-filepath-filter="" aria-label={t('records.page.filePathFilter')} placeholder={t('records.page.filePathPlaceholder')} value={filePath} onChange={(event) => setFilePath(event.currentTarget.value)} />
          </label>}
          <label className={styles.sortField}><span>{t('records.page.sortLabel')}</span><select aria-label={t('records.page.sortAria')} value={sort} onChange={(event) => setSort(event.target.value)}>
            {remoteTargetId === 'local' && search.trim() && <option value="relevance">{t('records.page.sortRelevance')}</option>}
            <option value="recent">{t('records.page.sortRecent')}</option>
            <option value="oldest">{t('records.page.sortOldest')}</option>
            <option value="messages">{t('records.page.sortMessages')}</option>
          </select></label>
        </div>
        {remoteTargetId !== 'local' && search.trim() && <p className={styles.remoteMetaNote} role="status" data-remote-metadata-search-notice=""><Icon name="info" size={14} /><span>{t('records.page.remoteMetadataSearchNotice')}</span></p>}
        {activeFilters.length > 0 && <div className={styles.resultLine}>
          <span>{listCount}</span>
          {filterChips.length > 0 && <div className={styles.activeFilters} role="group" aria-label={t('records.page.activeAria')}>
            {filterChips.map((item) => <FilterChip size="sm" active key={item.key} className={styles.filterChip} title={t('records.page.chipTitle')} onClick={item.clear}><span>{item.label}</span><Icon name="close" size={12} /></FilterChip>)}
          </div>}
          {!clearInState && clearAll}
        </div>}
      </div>
    </>}
  </header>;
  return (
    <section className={styles.page} aria-label={t('records.page.label')} data-host-target={remoteTargetId} data-mobile-detail={mobileDetail || undefined}><RemoteReadStatus state={remoteReads} /><RemoteRevalidatingNotice active={remoteReads.status.revalidating && !remoteReads.status.stale} /><RemoteAgentRecovery error={remoteAgentError} onRetry={() => void refresh()} />{sourceFailures.length > 0 && <StatusBanner tone="warning">{sourceFailures.map(item => `${tools.find(tool => tool.id === item.toolId)?.name ?? item.toolId}: ${item.message}`).join("；")}</StatusBanner>}
    {scanning && scanMode === 'manual' && <p className={styles.caveat} role="status">{t('records.page.scanning', { tool: tools.find(item => item.id === scanProgress?.toolId)?.name ?? scanProgress?.toolId ?? '', progress: scanProgress?.totalSources ? `${scanProgress.completedSources} / ${scanProgress.totalSources}` : t('records.page.discovering') })}<span className={styles.progress} aria-hidden="true"><span style={scanProgress?.totalSources ? { width: `${Math.min(100, (scanProgress.completedSources / scanProgress.totalSources) * 100)}%` } : undefined} data-indeterminate={!scanProgress?.totalSources || undefined} /></span><Button size="sm" onClick={() => void cancelScan()}>{t('records.page.stopScan')}</Button></p>}
    {ftsBackfill && !ftsBackfill.complete && ftsBackfill.sessionTotal > 0 && <p className={styles.caveat} role="status" data-fts-backfill-bar="">
      {t(ftsBackfill.running ? 'records.page.ftsBackfillProgress' : ftsBackfill.error ? 'records.page.ftsBackfillError' : 'records.page.ftsBackfillCancelled', {
        indexed: ftsBackfill.indexedTotal.toLocaleString(), total: ftsBackfill.sessionTotal.toLocaleString(),
      })}
      <span className={styles.progress} aria-hidden="true"><span style={{ width: Math.min(100, (ftsBackfill.indexedTotal / ftsBackfill.sessionTotal) * 100) + '%' }} /></span>
      <Button size="sm" disabled={changingIndex || (ftsBackfill.running && ftsBackfill.cancelled)} onClick={() => void toggleIndex()}>
        {t(ftsBackfill.running ? 'records.page.ftsBackfillCancel' : 'records.page.ftsBackfillResume')}
      </Button>
    </p>}
    {remoteTargetId !== 'local' && (filterLoading || remoteCancelled) && <div className={styles.remoteProgress} role="status"><span>{filterLoading ? t(remoteSlow ? 'records.page.remoteSlowHint' : 'records.page.remoteLoadingHint') : t('records.page.remoteCancelled')}</span><Button size="sm" variant="ghost" onClick={filterLoading ? cancelRemoteRead : () => void refresh()}>{t(filterLoading ? 'records.page.cancelRemoteRead' : 'records.page.retryList')}</Button></div>}
    {!sharedToasts && <ToastStack status={toasts.notice} alert={toasts.error} onDismiss={toasts.dismiss} />}
    <div className={styles.board} data-view={tab}>
    {header}
    <div className={styles.columns} {...tabPanelProps('records', 'sessions')} hidden={tab !== 'sessions'}>
      <aside className={styles.sessionLibrary} aria-label={t('records.page.libraryAria')}>
      {remoteTargetId === 'local' && batchMode && <div className={styles.batchBar} role="toolbar" aria-label={t('records.page.batchExport')} data-records-batch-bar="">
        <span className={styles.batchCount}>{t('records.page.batchSelectedCount', { count: batchSelectedIds.length })}</span>
        <Button size="sm" variant="ghost" disabled={!orderedSessions.length} onClick={selectAllVisibleBatch}>{t('records.page.batchSelectAll')}</Button>
        {batchSelectedIds.length > 0 && <Button size="sm" variant="ghost" onClick={() => setBatchSelected({})}>{t('records.page.batchClearSelection')}</Button>}
        <Button size="sm" disabled={batchSelectedIds.length === 0 || batchExporting} icon={<Icon name="download" size={13} />} onClick={() => { setBatchResult(null); setBatchDialogOpen(true); }}>{t('records.page.batchExport')}</Button>
        <Button size="sm" variant="ghost" onClick={toggleBatchMode}>{t('records.page.batchSelectExit')}</Button>
      </div>}
      {listError && sessions.length > 0 && <div className={styles.staleBanner}><StatusBanner tone="error" action={<Button size="sm" onClick={reloadList}>{t('records.page.retryList')}</Button>}>{t('records.page.listStale')}</StatusBanner></div>}
      <div className={styles.list} ref={sessionList} onScroll={event => { if (listVisible) listScrollTop.current = event.currentTarget.scrollTop; }} aria-label={t('records.page.listAria')} aria-busy={filterLoading || undefined}>{sessions.length ? <>{visibleGroups.flatMap(({ group, items, total }, groupIndex) => [
        <div key={`group-${groupIndex}-${group}`} className={styles.group} role="presentation" aria-hidden="true">{sort === 'relevance' && remoteTargetId === 'local' && search.trim() ? t('records.page.groupByRelevance') : sort === 'recent' ? groupLabel(group) : sort === 'messages' ? t('records.page.groupByMessages') : t('records.page.groupByTime')}{visibleGroups.length > 1 && <span>{total}</span>}</div>,
        ...items.map((item) => {
          const quickResumable = canQuickResume(item);
          const selectedRow = selectedId === item.id;
          const source = matchSource(item, committedQuery, remoteTargetId !== 'local');
          const preview = source === 'body' ? previews.get(item.id) : null;
          const field = source === 'id' ? item.nativeId : source === 'model' ? item.model : source === 'directory' ? item.cwd : null;
          const place = folderName(item) ?? t('records.page.noProject');
          const placeHint = [place, item.cwd].filter(Boolean).join('\n');
          const excerpt = preview ? `${preview.before}${preview.hit}${preview.after}` : field;
          return <div key={item.id} className={`${styles.sessionRow} ${selectedRow ? styles.selected : ''}`} data-resumable={!batchMode && quickResumable || undefined} data-batch-mode={batchMode || undefined}>
            {remoteTargetId === 'local' && batchMode && <input type="checkbox" className={styles.batchCheck} aria-label={t('records.page.batchSelectRow', { title: item.title || untitled })} checked={!!batchSelected[item.id]} onChange={() => toggleBatchItem(item.id)} />}
            <button type="button" data-session-id={item.id} data-history-preview={source === 'body' || undefined} aria-current={selectedRow ? 'true' : undefined}
              className={styles.sessionButton} onClick={() => openResult(item)} onDoubleClick={() => { if (quickResumable) void quickResumeSession(item); }}
              onKeyDown={(event) => {
                if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey) return;
                if (event.metaKey || event.ctrlKey) {
                  if (event.key === 'Enter' && quickResumable) { event.preventDefault(); if (!event.repeat) void quickResumeSession(item); }
                  return;
                }
                if (event.key === 'ArrowDown') { event.preventDefault(); moveSession(item, 1); }
                else if (event.key === 'ArrowUp') { event.preventDefault(); moveSession(item, -1); }
                else if (event.key === 'Home') { event.preventDefault(); focusSession(orderedSessions[0]); }
                else if (event.key === 'End') { event.preventDefault(); focusSession(orderedSessions.at(-1)); }
                else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); queryInput.current?.focus(); }
                else if (event.key === 'ArrowRight') { event.preventDefault(); if (!event.repeat) openResult(item); }
                else if (event.key === 'Enter' && event.repeat) event.preventDefault();
              }}>
              <span className={styles.rowTool} title={toolName(item.toolId)}><ToolIcon toolId={item.toolId} size={18} /><span className="sr-only">{toolName(item.toolId)}</span></span>
              <strong className={styles.rowTitle} title={item.title}>{source === 'title'
                ? <MatchedText text={searchLabel(item.title, committedQuery)} query={committedQuery} literal className={styles.searchHit} /> : item.title || untitled}</strong>
              <span className={styles.rowMeta}>
                {item.favorite && <span className={styles.favoriteMark} role="img" aria-label={t('records.page.favorited')}><Icon name="star" size={12} /></span>}
                {(item.partial || item.stale) && <span className={styles.rowIssue} role="img" title={rowIssue(item)} aria-label={rowIssue(item)}><Icon name="alert" size={12} /></span>}
                {excerpt ? <span className={styles.excerpt} title={`${placeHint}\n${excerpt}`}>
                  <span className="sr-only">{place} · {t(preview ? 'records.page.bodyHit' : source === 'id' ? 'records.page.idHit' : source === 'model' ? 'records.page.modelHit' : 'records.page.directoryHit')} </span>
                  {preview ? <>{preview.before}<mark className={styles.searchHit}>{preview.hit}</mark>{preview.after}</> : <MatchedText text={searchLabel(excerpt, committedQuery)} query={committedQuery} literal className={styles.searchHit} />}
                </span> : <>
                  <span className={styles.rowPlace} title={placeHint}>{place}</span>
                  <span className={styles.rowCount} title={t('records.reader.messageCount', { count: (item.messageCount ?? 0).toLocaleString() })}><span aria-hidden="true">{t('records.page.rowCount', { count: (item.messageCount ?? 0).toLocaleString() })}</span><span className="sr-only">{t('records.reader.messageCount', { count: (item.messageCount ?? 0).toLocaleString() })}</span></span>
                </>}
                <time title={day(item.updatedAt)}>{rowTime(item.updatedAt, sort === 'recent' ? group : 'earlier')}</time>
              </span>
            </button>
            {!batchMode && quickResumable && <button type="button" className={styles.rowResume} data-row-resume={item.id} disabled={busy} aria-label={t('records.page.quickResume')} title={t('records.page.quickResumeTitle')} onClick={() => void quickResumeSession(item)}><Icon name="play" size={14} /></button>}
          </div>;
        }),
      ])}{listVisible && visibleSessionCount < sessions.length && <div ref={observeSentinel} className={styles.listSentinel} role="status">{t('records.page.loadingMore')}</div>}</>
      : <StatePanel className={styles.listState} state={listState} twoLine rows={6} icon={listState === 'empty' ? 'records' : undefined}
          title={listError ? t('records.page.listFailed') : listLoading ? t('records.page.loading') : remoteCancelled ? t('records.page.remoteCancelledTitle') : indexGap ? t('records.page.indexTitle') : activeFilters.length ? t('records.page.noMatch') : t('records.page.emptyTitle')}
          detail={<>{listError ? t('records.page.listFailedHint') : remoteCancelled ? t('records.page.remoteCancelled') : indexGap ? selectedUnindexed?.history.reason : activeFilters.length ? t('records.page.noMatchHint') : t('records.page.emptyHint')}{!listError && !toolId && unindexedTools.map((tool) => <span key={tool.id} className={styles.stateNote}>{t('records.page.historyUnavailable', { tool: tool.name, reason: tool.history.reason })}</span>)}</>}
          action={listError ? <Button size="sm" onClick={reloadList}>{t('records.page.retryList')}</Button> : clearInState && clearAll} />}</div>
        <details className={styles.coverage}><summary>{!activeFilters.length && <b>{listCount}</b>}<span>{remoteTargetId !== 'local' ? t('records.page.remoteCoverage') : scanning || backgroundScanning ? t('records.page.syncing') : lastScanAt ? t('records.page.syncedAt', { time: timeOfDay(new Date(lastScanAt)) }) : t('records.page.localOnly')}{remoteTargetId === 'local' && scans.some((item) => item.failedCount || item.incomplete) ? t('records.page.partialSuffix') : ''}</span></summary>{remoteTargetId !== 'local' && <span>{t('records.page.remoteHistoryBounds')}</span>}{scans.length || unindexedTools.length ? <>{scans.map((item) => <span key={item.toolId}>{t('records.page.scanEntry', { tool: toolName(item.toolId), count: item.sourceCount })}{item.failedCount ? t('records.page.scanFailed', { count: item.failedCount }) : ''}{item.incomplete ? t('records.page.scanIncomplete') : ''}</span>)}{scans.flatMap((item) => item.detail && (item.failedCount || item.incomplete) ? item.detail.split('\n').filter(Boolean).map((line, index) => <span key={`${item.toolId}-failure-${index}`} className={styles.scanFailure}>{toolName(item.toolId)}：{line}</span>) : [])}{unindexedTools.map((tool) => <span key={tool.id}>{t('records.page.historyUnavailable', { tool: tool.name, reason: tool.history.reason })}</span>)}</> : <span>{t('records.page.scanEmpty')}</span>}</details>
      </aside>
      <div className={styles.readerArea} ref={measureReader} data-sides={sides}>
      {sides === 'both' && <aside className={sideStyles.side} data-place="start">{hasReader && outlineSection}</aside>}
      <div className={styles.readerColumn}>
        <Button ref={backRef} variant="ghost" size="sm" className={styles.backToList} onClick={() => { returnToList.current = true; setMobileDetail(false); }}>{t('records.page.backToList')}</Button>
      <div className={styles.detail} ref={detailRef} onScroll={rememberPosition}>
        {selected ? <>
        {openedChild && openedTrail ? <nav className={styles.childTrail} aria-label={t('records.association.trail')}>
          <button type="button" title={selected.session.title || undefined} onClick={() => setChildPath([])}>{selected.session.title || untitled}</button>
          {openedTrail.map((node, index) => {
            const title = childTitle(node.name, t('records.association.unnamed'));
            const last = index === openedTrail.length - 1;
            return <span key={node.key}>
              <span aria-hidden="true">/</span>
              {last ? <span aria-current="page" title={title}>{title}</span> : <button type="button" title={title} onClick={() => setChildPath(childPath.slice(0, index + 1))}>{title}</button>}
            </span>;
          })}
        </nav> : null}
        {openedChild && !openedChild.readable ? <><div className={styles.closedBar}>{detailHead(null)}{detailNotice}</div>{detailIntro}<StatePanel className={styles.detailState} state="empty" icon="records" title={t('records.association.unreadable')} /></> : readerDetail && <SessionReader key={readerKey} detail={readerDetail}
          visit={visiting ? { query: visiting.query, current: visitIndex, onReturn: finishVisit } : undefined} toolName={toolName(selected.session.toolId)} children={selectedFacet?.state === 'available' ? (openedChild ? openedChild.children : selected.children) : undefined} onOpenChild={openChild} context={readerContext} onContextChange={saveReading} head={detailHead} intro={detailIntro} notice={barNotice} jumpRef={jumpToMessage} onActiveQuestion={handleActiveQuestion} outline={sides === 'none' && outline.length > 1 ? compactOutlineList : undefined} moreRef={actionsRef} onDistill={remoteTargetId === 'local' ? setDistill : undefined} />}
      </> : detailError ? <StatePanel className={styles.detailState} state="error" title={t('records.page.openFailed')} detail={detailError} action={<Button size="sm" onClick={retryDetail}>{t('records.page.reloadSession')}</Button>} /> : (selectedId && sessions.some((item) => item.id === selectedId)) || (remoteLoading && !sessions.length) ? <div className={styles.detailLoading} role="status" aria-label={t('records.page.loadingSession')}><span className={styles.detailSkeleton} /><span className={styles.detailSkeleton} data-size="short" /><span className={styles.detailSkeleton} data-size="block" /></div>
      : sessions.length > 0 && <StatePanel className={styles.detailState} state="empty" icon="records" title={t('records.page.pickSessionTitle')} detail={t('records.page.pickSession')} />}</div>
      </div>
      {/* The column stays while another session loads, so the text beside it does not shift. */}
      {sides !== 'none' && selectedId && <aside className={sideStyles.side} aria-label={sides === 'one' ? t('records.outline.panelTabsAria') : t('records.facts.title')}>
        {sides === 'one' ? (
          <>
            <div className={sideStyles.sideTabs} role="tablist" aria-label={t('records.outline.panelTabsAria')}>
              <button type="button" role="tab" className={sideStyles.sideTab} aria-selected={effectiveSideTab === 'outline'} disabled={!hasReader} onClick={() => setSideTab('outline')}>
                <span>{t('records.outline.title')}</span>
                <span className={sideStyles.sideCount}>{outline.length.toLocaleString()}</span>
              </button>
              <button type="button" role="tab" className={sideStyles.sideTab} aria-selected={effectiveSideTab === 'facts'} onClick={() => setSideTab('facts')}>
                <span>{t('records.facts.title')}</span>
                {factsAttention && <span className={sideStyles.sideDot} aria-hidden="true" />}
              </button>
            </div>
            {effectiveSideTab === 'outline' && hasReader ? (
              <nav className={sideStyles.section} data-fill="" aria-label={t('records.outline.title')}>{outlineList}</nav>
            ) : (
              selected && !openedChild && <section className={sideStyles.section} aria-label={t('records.facts.title')}><div className={sideStyles.factsScroll}><SessionFacts facts={facts} /></div></section>
            )}
          </>
        ) : (
          selected && !openedChild && <section className={sideStyles.section}><h3>{t('records.facts.title')}</h3><div className={sideStyles.factsScroll}><SessionFacts facts={facts} /></div></section>
        )}
      </aside>}
      </div>
    </div>
    {distill && <PageVisibility.Provider value={active && tab === 'sessions'}><SessionDistillDialog
      request={distill}
      tools={tools}
      onOpenSaved={onOpenSaved}
      fallbackFocus={() => detailRef.current?.querySelector<HTMLElement>('[data-reader-more] > summary') ?? null}
      onClose={() => setDistill(null)}
    /></PageVisibility.Provider>}
    {remoteTargetId === 'local' && <div className={styles.usagePane} {...tabPanelProps('records', 'usage')} hidden={tab !== 'usage'}><UsageDashboard actions={usageActions} search={search} onSearchChange={setSearch} favoriteOnly={favoriteOnly} onClearSearch={() => setSearch('')} onClearFavoriteOnly={() => setFavoriteOnly(false)} active={active && tab === 'usage'} tools={tools} projects={projects} prices={prices} onPricesChange={setPrices}
      scanVersion={scanVersion} scanning={scanning || backgroundScanning} lastScanAt={lastScanAt} onOpenSession={openSession} onOpenQuota={() => { setQuotaFocus(null); setTab('quota'); }} notify={notify} /></div>}
    {remoteTargetId === 'local' && <div className={styles.usagePane} {...tabPanelProps('records', 'quota')} hidden={tab !== 'quota'}><QuotaOverview active={active && tab === 'quota'} tools={tools} focus={quotaFocus} onOpenConfig={onOpenConnections} onOpenPlace={setTab} /></div>}
    </div>
    <GuideDialog
      open={batchDialogOpen}
      closeDisabled={batchExporting}
      title={t('records.page.batchExportTitle', { count: batchSelectedIds.length })}
      hint={t('records.page.batchExportHint')}
      onClose={() => { if (!batchExporting) { setBatchDialogOpen(false); setBatchResult(null); } }}
      footer={
        <>
          <Button disabled={batchExporting} onClick={() => { setBatchDialogOpen(false); setBatchResult(null); }}>{t('common.dialog.close')}</Button>
          <span className="dialog-footer-gap" />
          <Button variant="primary" loading={batchExporting} disabled={batchExporting || batchSelectedIds.length === 0} onClick={() => void runBatchExport()}>
            {batchExporting ? t('records.page.batchExporting') : t('records.page.batchExportConfirm')}
          </Button>
        </>
      }
    >
      <div className={styles.batchDialog} data-records-batch-dialog="">
        <div className={styles.batchField}>
          <span>{t('records.page.batchExportFormat')}</span>
          <Segmented
            size="sm"
            label={t('records.page.batchExportFormat')}
            value={batchFormat}
            onChange={(value) => setBatchFormat(value)}
            options={[
              { value: 'markdown', label: 'Markdown' },
              { value: 'json', label: 'JSON' },
            ]}
          />
        </div>
        <div className={styles.batchField}>
          <span>{t('records.page.batchExportMode')}</span>
          <Segmented
            size="sm"
            label={t('records.page.batchExportMode')}
            value={batchOutputMode}
            onChange={(value) => setBatchOutputMode(value)}
            options={[
              { value: 'file', label: t('records.page.batchExportMergedFile') },
              { value: 'directory', label: t('records.page.batchExportDirectory') },
            ]}
          />
        </div>
        <p className={styles.batchNote}><Icon name="shield" size={14} /><span>{t('records.page.batchExportSecurityNote')}</span></p>
        {batchResult && batchResult.skipped.length > 0 && (
          <div className={styles.batchSkipped} role="status">
            <strong>{t('records.page.batchExportSkippedTitle', { count: batchResult.skipped.length })}</strong>
            <ul>
              {batchResult.skipped.map((item) => <li key={item.sessionId}>{item.sessionId}: {item.reason}</li>)}
            </ul>
          </div>
        )}
      </div>
    </GuideDialog>
  </section>);
}
