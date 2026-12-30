import { useCallback, useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, IconButton, StatePanel } from '../../components/ui';
import { navigateChoices } from '../../lib/choiceNavigation';
import { useToastContext } from '../../lib/toast';
import { native, nativeAvailable } from '../../lib/native';
import { displayPath, distinctPaths } from '../../lib/paths';
import type { HistorySession } from '../../types/history';
import type { LaunchMode, LaunchSettings } from '../../types/launch';
import type { AdapterDescriptor } from '../../types/native';
import { homeMemory } from './homeMemory';
import { useLiveSessions } from '../sessions/liveSessions';
import { recentResumePlan } from '../sessions/workbenchLaunch';
import { relativeTime } from './relativeTime';
import styles from './RecentSessions.module.css';

const LIMIT = 24;
type SessionList = 'live' | 'saved';
type PageAnchor = { list: SessionList; id: string; offset: number };

/** A narrow column has two rows. A full-width strip fits two to four items side by side. */
function useSessionColumns() {
  const [columns, setColumns] = useState(1);
  const ref = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    const measure = () => setColumns(Math.min(4, Math.max(1, Math.floor(node.clientWidth / 256))));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return { ref, columns };
}

/** Running sessions as the workbench names them, then indexed local conversations. Reads never trigger a scan, and an empty/failed read is explicit. */
export function RecentSessions({ tools, settings, active, remoteTargetId = 'local', onResume, onOpenSession, onOpenLive, onOpenRecords, actions, children }: {
  tools: AdapterDescriptor[];
  settings: LaunchSettings | null;
  active: boolean;
  remoteTargetId?: string;
  onResume: (session: HistorySession, mode: LaunchMode) => Promise<'workbench' | 'terminal' | 'failed'>;
  onOpenSession?: (session: HistorySession) => void;
  onOpenLive?: (sessionId: string) => void;
  onOpenRecords: () => void;
  /** Other ways back into a session, beside the records. */
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const live = useLiveSessions(remoteTargetId);
  const { t, i18n } = useTranslation();
  const toasts = useToastContext();
  const { ref, columns } = useSessionColumns();
  const [view, setView] = useState<SessionList>('live');
  const [anchor, setAnchor] = useState<PageAnchor | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [readFailed, setReadFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const managed = new Map(tools.filter((tool) => tool.launchForm !== 'desktop').map((tool) => [tool.id, tool]));
  const toolKey = [...managed.keys()].join('|');
  const [known] = useState(() => homeMemory.sessions?.tools === toolKey ? homeMemory.sessions.items : null);
  const [sessions, setSessions] = useState<HistorySession[]>(known ?? []);

  const isRemote = remoteTargetId !== 'local';
  useEffect(() => {
    if (!nativeAvailable || !active || isRemote || !toolKey) return;
    let live = true;
    setLoading(true);
    void native.listHistorySessions({ limit: LIMIT }).then((result) => {
      if (!live || !Array.isArray(result)) return;
      const items = result
        .filter((item) => item.nativeId && managed.has(item.toolId))
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      homeMemory.sessions = { tools: toolKey, items };
      setSessions(items);
      setReadFailed(false);
    }).catch(() => { if (live) setReadFailed(true); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
    // The managed set is compared by its ids; the map itself is rebuilt every render.
  }, [active, isRemote, toolKey, reload]);

  if (!nativeAvailable || (!toolKey && !live.length)) return null;
  const when = (stamp: number | null) => !stamp ? null
    : Math.abs(stamp - Date.now()) < 30_000 ? t('home.recent.justNow') : relativeTime(stamp, i18n.language);

  async function resume(session: HistorySession, mode: LaunchMode) {
    if (busy) return;
    setBusy(session.id);
    try {
      // An external terminal only confirms the request; it never claims the CLI resumed.
      if (await onResume(session, mode) === 'terminal') toasts?.showNotice(t('home.recent.terminalRequested'));
    } finally { setBusy(null); }
  }

  // What waits comes first, then what works; a saved record of a session that still runs is the same work twice.
  const saved = isRemote ? [] : sessions.filter((session) => managed.has(session.toolId)
    && !live.some((item) => item.toolId === session.toolId && item.directory === session.cwd && item.title === session.title.trim()));
  const both = live.length > 0 && saved.length > 0;
  const showLive = live.length > 0 && (!both || view === 'live');
  const currentList = showLive ? 'live' : 'saved';
  const items = showLive ? live : saved;
  const total = items.length;
  // Follow the first item the user paged to across reflows and new arrivals. Page one
  // stays at the beginning so a newly waiting session can always lead it.
  const position = anchor?.list === currentList ? items.findIndex(item => item.id === anchor.id) : 0;
  const first = position < 0 ? anchor?.offset ?? 0 : position;
  const size = Math.max(columns, 2);
  function goTo(offset: number) {
    if (!items[offset]) return;
    setAnchor(offset === 0 ? null : { list: currentList, id: items[offset].id, offset });
  }
  const pages = Math.ceil(total / size);
  const page = Math.max(0, Math.min(Math.floor(first / size), pages - 1));
  const start = page * size;
  const end = start + size;
  const listStyle = { '--session-columns': Math.min(columns, total || size) } as CSSProperties;
  const folders = distinctPaths([
    ...live.map(item => item.directory),
    ...sessions.flatMap(session => !isRemote && session.cwd ? [session.cwd] : []),
  ], 1);
  const empty = !total && (isRemote || (!loading && !readFailed));
  const pending = !isRemote && !total && loading && !known && !readFailed;
  const heading = <div className={'section-heading ' + styles.heading} data-empty={empty || undefined}>
    <h2 id="home-recent-title" className={empty ? 'sr-only' : undefined} onKeyDown={both ? navigateChoices : undefined}>
      {both ? (['live', 'saved'] as const).map((id) => (
        <button type="button" key={id} aria-pressed={view === id} tabIndex={view === id ? 0 : -1} onClick={() => {
          if (view !== id) { setView(id); setAnchor(null); }
        }}>
          {t(id === 'live' ? 'home.recent.liveSwitch' : 'home.recent.savedSwitch')}
          {id === 'live' && <small>{live.length}</small>}
        </button>
      )) : <>
        <Icon name={showLive ? 'terminal' : 'records'} size={18} />
        {t(showLive ? 'home.recent.live' : 'home.recent.title')}{showLive && <small>{live.length}</small>}
      </>}
    </h2>
    {empty && <span role="status">{t(isRemote ? 'home.recent.remoteTitle' : 'home.recent.emptyTitle')}</span>}
    {pages > 1 && <div className={styles.pages}>
      <IconButton size="sm" icon={<Icon name="chevronLeft" />} aria-label={t('home.recent.previous')}
        aria-disabled={page === 0} onClick={() => page > 0 && goTo(start - size)} />
      <span aria-live="polite" aria-atomic="true">{page + 1} / {pages}</span>
      <IconButton size="sm" icon={<Icon name="chevronRight" />} aria-label={t('home.recent.next')}
        aria-disabled={page + 1 >= pages} onClick={() => page + 1 < pages && goTo(end)} />
    </div>}
    <div className={styles.actions}>
      {actions}
      <Button variant="ghost" size="sm" icon={<Icon name="arrowUpRight" size={14} />} aria-label={t('home.recent.viewAll')}
        title={t('home.recent.viewAll')} onClick={onOpenRecords}><span>{t('home.recent.viewAll')}</span></Button>
    </div>
  </div>;
  return <section ref={ref} className={styles.recent + ' home-recent'} aria-labelledby="home-recent-title" data-home-section="recent"
    data-has-list={!!total || pending || undefined} data-remote-hint={isRemote || undefined}>
    {heading}
    {children}
    {readFailed && !isRemote && <StatePanel state="error" layout="inline" className={styles.state} title={t(sessions.length ? 'home.recent.refreshFailed' : 'home.recent.loadFailed')} action={<Button size="sm" variant="ghost" loading={loading} onClick={() => setReload((value) => value + 1)}>{t('home.recent.retry')}</Button>} />}
    {pending
      // The placeholders take the places of the cards, so the page below does not move when they arrive.
      ? <><span className="sr-only" role="status">{t('home.recent.loading')}</span><ul className={styles.cards} style={listStyle} aria-hidden="true">{Array.from({ length: size }, (_, index) => <li key={index} className={`${styles.card} ${styles.pending}`}><span className="skeleton-block" /></li>)}</ul></>
      : total > 0 && <ul className={styles.cards} style={listStyle}>
        {showLive && live.slice(start, end).map((item) => {
          const tool = managed.get(item.toolId)?.name ?? item.toolId;
          const description = [tool, displayPath(item.directory), item.label].filter(Boolean).join(' · ');
          const folder = folders.get(item.directory);
          const place = folder && (folder.endsWith('/' + item.place) || folder.endsWith('\\' + item.place)) ? folder : item.place;
          return <li key={`live:${item.id}`} className={styles.card} data-live-session={item.id} data-activity={item.state}>
            <button type="button" className={styles.open} title={`${item.title}\n${description}`} aria-description={description} aria-label={t('home.recent.openLiveAria', { title: item.title })} onClick={() => onOpenLive?.(item.id)}>
              <ToolIcon toolId={item.toolId} size={24} />
              <span className={styles.copy}><strong>{item.title}</strong><span className={styles.meta}><span>{place}</span>{item.state !== 'idle' && <span data-state={item.state}>{item.label}</span>}</span></span>
            </button>
          </li>;
        })}
        {!showLive && saved.slice(start, end).map((session) => {
          const title = session.title.trim() || t('home.recent.untitled');
          const descriptor = managed.get(session.toolId);
          const tool = descriptor?.name ?? session.toolId;
          const { mode } = recentResumePlan(descriptor, settings, session);
          const action = t(mode === 'yolo' ? 'home.recent.resumeYoloAria' : 'home.recent.resumeAria', { title });
          const folder = session.cwd && folders.get(session.cwd);
          const description = [tool, session.cwd && displayPath(session.cwd)].filter(Boolean).join(' · ');
          return <li key={`saved:${session.id}`} className={styles.card} data-saved-session={session.id}>
            <button type="button" className={styles.open} title={`${title}\n${description}`} aria-description={description} aria-label={t('home.recent.openAria', { title })} disabled={!onOpenSession} onClick={() => onOpenSession?.(session)}>
              <ToolIcon toolId={session.toolId} size={24} />
              <span className={styles.copy}><strong>{title}</strong><span className={styles.meta}>{folder && <span>{folder}</span>}<span>{when(session.updatedAt)}</span></span></span>
            </button>
            <span className={styles.resume}>
              <Button size="sm" variant="ghost" icon={<Icon name="play" size={14} />} loading={busy === session.id} disabled={!!busy && busy !== session.id}
                aria-label={action} aria-description={description} title={action} data-yolo={mode === 'yolo' || undefined}
                onClick={() => void resume(session, mode)}><span>{mode === 'yolo' ? 'YOLO' : t('home.recent.resume')}</span></Button>
            </span>
          </li>;
        })}
      </ul>}
  </section>;
}
