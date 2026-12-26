import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, StatePanel } from '../../components/ui';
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

const LIMIT = 6;
/** Cards in the one row a wide page has room for; narrower ones hide the last. */
const CARDS = 4;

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
  const live = useLiveSessions();
  const { t, i18n } = useTranslation();
  const toasts = useToastContext();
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
    void native.listHistorySessions({ limit: 24 }).then((result) => {
      if (!live || !Array.isArray(result)) return;
      const items = result
        .filter((item) => item.nativeId && managed.has(item.toolId))
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        .slice(0, LIMIT);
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
  const order = { waiting: 0, failed: 1, working: 2, idle: 3 };
  const running = [...live].sort((a, b) => order[a.state] - order[b.state] || b.startedAt - a.startedAt).slice(0, CARDS);
  const saved = isRemote ? [] : sessions.filter((session) => managed.has(session.toolId) && !live.some((item) => item.toolId === session.toolId && item.directory === session.cwd && item.title === session.title.trim())).slice(0, CARDS - running.length);
  const folders = distinctPaths([
    ...live.map(item => item.directory),
    ...sessions.flatMap(session => !isRemote && session.cwd ? [session.cwd] : []),
  ], 1);
  const empty = !running.length && (isRemote || (!loading && !sessions.length && !readFailed));
  const heading = <div className={`section-heading ${empty ? styles.empty : ''}`}>
    <h2 id="home-recent-title" className={empty ? 'sr-only' : undefined}>
      {t(running.length ? 'home.recent.live' : 'home.recent.title')}{live.length > 0 && <small>{live.length}</small>}
    </h2>
    {empty && <span role="status">{t(isRemote ? 'home.recent.remoteTitle' : 'home.recent.emptyTitle')}</span>}
    {actions}
    <Button variant="ghost" size="sm" onClick={onOpenRecords}>{t('home.recent.viewAll')}</Button>
  </div>;
  return <section className={`${styles.recent} home-recent`} aria-labelledby="home-recent-title" data-home-section="recent" data-remote-hint={isRemote || undefined}>
    {heading}
    {children}
    {readFailed && !isRemote && <StatePanel state="error" layout="inline" className={styles.state} title={t(sessions.length ? 'home.recent.refreshFailed' : 'home.recent.loadFailed')} action={<Button size="sm" variant="ghost" loading={loading} onClick={() => setReload((value) => value + 1)}>{t('home.recent.retry')}</Button>} />}
    {!isRemote && !running.length && loading && !known && !sessions.length && !readFailed
      // The placeholders take the places of the cards, so the page below does not move when they arrive.
      ? <><span className="sr-only" role="status">{t('home.recent.loading')}</span><ul className={styles.cards} aria-hidden="true">{Array.from({ length: CARDS }, (_, index) => <li key={index} className={`${styles.card} ${styles.pending}`}><span className="skeleton-block" /></li>)}</ul></>
      : running.length + saved.length > 0 && <ul className={styles.cards}>
        {running.map((item) => {
          const tool = managed.get(item.toolId)?.name ?? item.toolId;
          const description = [tool, displayPath(item.directory), item.label].filter(Boolean).join(' · ');
          const folder = folders.get(item.directory);
          const place = folder && (folder.endsWith('/' + item.place) || folder.endsWith('\\' + item.place)) ? folder : item.place;
          return <li key={`live:${item.id}`} className={styles.card} data-live-session={item.id}>
            <button type="button" className={styles.open} title={`${item.title}\n${description}`} aria-description={description} aria-label={t('home.recent.openLiveAria', { title: item.title })} onClick={() => onOpenLive?.(item.id)}>
              <ToolIcon toolId={item.toolId} size={18} />
              <span className={styles.copy}><strong>{item.title}</strong><span className={styles.meta}><span>{place}</span>{item.state !== 'idle' && <span data-state={item.state}>{item.label}</span>}</span></span>
            </button>
          </li>;
        })}
        {saved.map((session) => {
          const title = session.title.trim() || t('home.recent.untitled');
          const descriptor = managed.get(session.toolId);
          const tool = descriptor?.name ?? session.toolId;
          const { mode } = recentResumePlan(descriptor, settings, session);
          const action = t(mode === 'yolo' ? 'home.recent.resumeYoloAria' : 'home.recent.resumeAria', { title });
          const folder = session.cwd && folders.get(session.cwd);
          const description = [tool, session.cwd && displayPath(session.cwd)].filter(Boolean).join(' · ');
          return <li key={`saved:${session.id}`} className={styles.card}>
            <button type="button" className={styles.open} title={`${title}\n${description}`} aria-description={description} aria-label={t('home.recent.openAria', { title })} disabled={!onOpenSession} onClick={() => onOpenSession?.(session)}>
              <ToolIcon toolId={session.toolId} size={18} />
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
