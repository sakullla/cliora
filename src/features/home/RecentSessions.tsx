import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, InlineMeta, ListRow, StatePanel } from '../../components/ui';
import { useToastContext } from '../../lib/toast';
import { native, nativeAvailable } from '../../lib/native';
import { shortPath, displayPath } from '../../lib/paths';
import type { HistorySession } from '../../types/history';
import type { AdapterDescriptor } from '../../types/native';
import { homeMemory } from './homeMemory';
import { PathLabel, sharedFolders } from './PathLabel';
import { relativeTime } from './relativeTime';
import styles from './RecentSessions.module.css';

const LIMIT = 6;

/** Indexed local conversations. Reads never trigger a scan, and an empty/failed read is explicit. */
export function RecentSessions({ tools, active, remoteTargetId = 'local', onResume, onOpenSession, onOpenRecords }: {
  tools: AdapterDescriptor[];
  active: boolean;
  remoteTargetId?: string;
  onResume: (session: HistorySession) => Promise<'workbench' | 'terminal' | 'failed'>;
  onOpenSession?: (session: HistorySession) => void;
  onOpenRecords: () => void;
}) {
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

  if (isRemote) {
    return <section className={`${styles.recent} home-recent`} aria-labelledby="home-recent-title" data-home-section="recent" data-remote-hint>
      <div className="section-heading">
        <h2 id="home-recent-title">{t('home.recent.title')}</h2>
        <Button variant="ghost" size="sm" onClick={onOpenRecords}>{t('home.recent.viewAll')} <span aria-hidden="true">→</span></Button>
      </div>
      <StatePanel state="empty" layout="inline" icon="globe" className={styles.state} title={t('home.recent.remoteTitle')} detail={t('home.recent.remoteDetail')} />
    </section>;
  }

  return <section className={`${styles.recent} home-recent`} aria-labelledby="home-recent-title" data-home-section="recent">
    <div className="section-heading">
      <h2 id="home-recent-title">{t('home.recent.title')}</h2>
      <Button variant="ghost" size="sm" onClick={onOpenRecords}>{t('home.recent.viewAll')} <span aria-hidden="true">→</span></Button>
    </div>
    {readFailed && <StatePanel state="error" layout="inline" className={styles.state} title={t(sessions.length ? 'home.recent.refreshFailed' : 'home.recent.loadFailed')} action={<Button size="sm" variant="ghost" loading={loading} onClick={() => setReload((value) => value + 1)}>{t('home.recent.retry')}</Button>} />}
    {loading && !known && !sessions.length && !readFailed
      // The placeholders take the places of the rows, so the page below does not move when they arrive.
      ? <><span className="sr-only" role="status">{t('home.recent.loading')}</span><ul className={styles.list} aria-hidden="true">{Array.from({ length: LIMIT }, (_, index) => <li key={index} className={styles.pending}><span className="skeleton-block" /></li>)}</ul></>
      : sessions.length === 0 && !readFailed ? <StatePanel state="empty" layout="inline" className={styles.state} title={t('home.recent.emptyTitle')} detail={t('home.recent.emptyDetail')} />
      : sessions.length > 0 && <ul className={styles.list}>
        {sessions.map((session) => {
          const title = session.title.trim() || t('home.recent.untitled');
          const tool = managed.get(session.toolId)?.name ?? session.toolId;
          return <li key={session.id}><ListRow
            title={title}
            titleText={`${title}\n${tool}`}
            leading={<span title={tool}><ToolIcon toolId={session.toolId} size={20} /></span>}
            meta={<InlineMeta items={[
              { content: when(session.updatedAt), keep: true },
              session.cwd && { content: <PathLabel path={session.cwd} label={shortPath(session.cwd)} shared={shared} />, title: displayPath(session.cwd), mono: true, shrink: true },
            ]} />}
            onOpen={onOpenSession && (() => onOpenSession(session))}
            openLabel={t('home.recent.openAria', { title })}
            trailing={<Button size="sm" variant="secondary" icon={<Icon name="play" size={13} />} loading={busy === session.id} disabled={!!busy && busy !== session.id} aria-label={t('home.recent.resumeAria', { title })} title={t('home.recent.resumeAria', { title })} onClick={() => void resume(session)}>{t('home.recent.resume')}</Button>}
          /></li>;
        })}
      </ul>}
  </section>;
}
