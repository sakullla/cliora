import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, StatePanel } from '../../components/ui';
import { useToastContext } from '../../lib/toast';
import { native, nativeAvailable } from '../../lib/native';
import { shortPath, displayPath } from '../../lib/paths';
import type { HistorySession } from '../../types/history';
import type { AdapterDescriptor } from '../../types/native';
import { homeMemory } from './homeMemory';
import { useLiveSessions } from '../sessions/liveSessions';
import { sharedFolders } from './PathLabel';
import { relativeTime } from './relativeTime';
import styles from './RecentSessions.module.css';

const LIMIT = 6;
/** Cards in the one row a wide page has room for; narrower ones hide the last. */
const CARDS = 4;

/** Running sessions as the workbench names them, then indexed local conversations. Reads never trigger a scan, and an empty/failed read is explicit. */
export function RecentSessions({ tools, active, remoteTargetId = 'local', onResume, onOpenSession, onOpenLive, onOpenRecords, actions }: {
  tools: AdapterDescriptor[];
  active: boolean;
  remoteTargetId?: string;
  onResume: (session: HistorySession) => Promise<'workbench' | 'terminal' | 'failed'>;
  onOpenSession?: (session: HistorySession) => void;
  onOpenLive?: (sessionId: string) => void;
  onOpenRecords: () => void;
  /** Other ways back into a session, beside the records. */
  actions?: ReactNode;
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
    if (!nativeAvailable || !active || isRemote) return;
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

  if (!nativeAvailable) return null;
  const shared = sharedFolders(sessions.flatMap((session) => session.cwd ? [session.cwd] : []));
  const when = (stamp: number | null) => !stamp ? null
    : Math.abs(stamp - Date.now()) < 30_000 ? t('home.recent.justNow') : relativeTime(stamp, i18n.language);

  async function resume(session: HistorySession) {
    if (busy) return;
    setBusy(session.id);
    try {
      // An external terminal only confirms the request; it never claims the CLI resumed.
      if (await onResume(session) === 'terminal') toasts?.showNotice(t('home.recent.terminalRequested'));
    } finally { setBusy(null); }
  }

  // What waits comes first, then what works; a saved record of a session that still runs is the same work twice.
  const order = { waiting: 0, failed: 1, working: 2, idle: 3 };
  const running = [...live].sort((a, b) => order[a.state] - order[b.state] || b.startedAt - a.startedAt).slice(0, CARDS);
  const saved = isRemote ? [] : sessions.filter((session) => !live.some((item) => item.toolId === session.toolId && item.directory === session.cwd && item.title === session.title.trim())).slice(0, CARDS - running.length);
  const heading = <div className="section-heading">
    <h2 id="home-recent-title">{t(running.length ? 'home.recent.live' : 'home.recent.title')}{live.length > 0 && <small>{live.length}</small>}</h2>
    {actions}
    <Button variant="ghost" size="sm" onClick={onOpenRecords}>{t('home.recent.viewAll')} <span aria-hidden="true">→</span></Button>
  </div>;
  return <section className={`${styles.recent} home-recent`} aria-labelledby="home-recent-title" data-home-section="recent" data-remote-hint={isRemote || undefined}>
    {heading}
    {isRemote && !running.length && <StatePanel state="empty" layout="inline" icon="globe" className={styles.state} title={t('home.recent.remoteTitle')} detail={t('home.recent.remoteDetail')} />}
    {readFailed && !isRemote && <StatePanel state="error" layout="inline" className={styles.state} title={t(sessions.length ? 'home.recent.refreshFailed' : 'home.recent.loadFailed')} action={<Button size="sm" variant="ghost" loading={loading} onClick={() => setReload((value) => value + 1)}>{t('home.recent.retry')}</Button>} />}
    {!isRemote && !running.length && loading && !known && !sessions.length && !readFailed
      // The placeholders take the places of the cards, so the page below does not move when they arrive.
      ? <><span className="sr-only" role="status">{t('home.recent.loading')}</span><ul className={styles.cards} aria-hidden="true">{Array.from({ length: CARDS }, (_, index) => <li key={index} className={`${styles.card} ${styles.pending}`}><span className="skeleton-block" /></li>)}</ul></>
      : !isRemote && !running.length && !sessions.length && !readFailed ? <StatePanel state="empty" layout="inline" className={styles.state} title={t('home.recent.emptyTitle')} detail={t('home.recent.emptyDetail')} />
      : running.length + saved.length > 0 && <ul className={styles.cards}>
        {running.map((item) => {
          const tool = managed.get(item.toolId)?.name ?? item.toolId;
          return <li key={item.id} className={styles.card} data-live-session={item.id}>
            <button type="button" className={styles.open} title={`${item.title}\n${tool} · ${displayPath(item.directory)}`} aria-label={t('home.recent.openLiveAria', { title: item.title })} onClick={() => onOpenLive?.(item.id)}>
              <ToolIcon toolId={item.toolId} size={18} />
              <span className={styles.copy}><strong>{item.title}</strong><span className={styles.meta}><span>{item.place}</span><span data-state={item.state}>{item.label}</span></span></span>
            </button>
            <span className={styles.mark} data-state={item.state} aria-hidden="true" />
          </li>;
        })}
        {saved.map((session) => {
          const title = session.title.trim() || t('home.recent.untitled');
          const tool = managed.get(session.toolId)?.name ?? session.toolId;
          const folder = session.cwd ? displayPath(session.cwd).split(/[\\/]/).filter(Boolean).at(-1) : '';
          return <li key={session.id} className={styles.card}>
            <button type="button" className={styles.open} title={[title, [tool, session.cwd && displayPath(session.cwd)].filter(Boolean).join(' · ')].join('\n')} aria-label={t('home.recent.openAria', { title })} disabled={!onOpenSession} onClick={() => onOpenSession?.(session)}>
              <ToolIcon toolId={session.toolId} size={18} />
              <span className={styles.copy}><strong>{title}</strong><span className={styles.meta}>{folder && <span>{shared.has(folder) ? shortPath(session.cwd!) : folder}</span>}<span>{when(session.updatedAt)}</span></span></span>
            </button>
            <span className={styles.resume}><Button size="sm" variant="secondary" icon={<Icon name="play" size={13} />} loading={busy === session.id} disabled={!!busy && busy !== session.id} aria-label={t('home.recent.resumeAria', { title })} title={t('home.recent.resumeAria', { title })} onClick={() => void resume(session)}>{t('home.recent.resume')}</Button></span>
          </li>;
        })}
      </ul>}
  </section>;
}
