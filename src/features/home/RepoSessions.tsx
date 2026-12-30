import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { RowMenu } from '../../components/RowMenu';
import { ToolIcon } from '../../components/ToolIcon';
import { useLiveSessions, type LiveSession } from '../sessions/liveSessions';
import { normalizeRailDirectoryKey } from '../sessions/railTitle';
import styles from './RepoRows.module.css';

/** Only sessions in this checkout count. Two branches of the same repo can have different work. */
export function useSessionsByDirectory(targetId = 'local') {
  const live = useLiveSessions(targetId);
  return useMemo(() => {
    const options = targetId === 'local' ? undefined : { caseInsensitive: false };
    const index = new Map<string, LiveSession[]>();
    for (const item of live) {
      const key = normalizeRailDirectoryKey(item.directory, options);
      if (!key) continue;
      const items = index.get(key);
      if (items) items.push(item);
      else index.set(key, [item]);
    }
    return (directory?: string | null) => index.get(normalizeRailDirectoryKey(directory, options));
  }, [live, targetId]);
}

/** Resume the only session directly. For several, let the user pick, with requests first. */
export function RepoSessions({ name, items, onOpen }: {
  name: string;
  items: LiveSession[];
  onOpen: (id: string) => void;
}) {
  const { t } = useTranslation();
  const first = items[0];
  const multiple = items.length > 1;
  const status = first.state === 'idle' ? null : t(`home.repos.activity.${first.state}`);
  const summary = t('home.repos.openSessions', { name, count: items.length });
  const label = t('home.recent.openLiveAria', { title: first.title });
  const hint = [name, first.title, first.label].filter(Boolean).join(' · ');
  const icon = <>
    {status && <span data-state={first.state}>{!multiple && status}</span>}
    {(multiple || !status) && <><Icon name="chat" size={14} /><b>{items.length}</b></>}
  </>;
  return <div className={styles.openSessions} data-repo-sessions={items.length}>
    {multiple
      ? <RowMenu label={summary} title={[summary, status].filter(Boolean).join(' · ')} icon={icon} className={styles.sessionLink}>
        {() => items.map(item => <button type="button" key={item.id} role="menuitem" title={item.title}
          onClick={() => onOpen(item.id)}>
          <ToolIcon toolId={item.toolId} size={15} />
          <span className={styles.sessionName}>{item.title}</span>
          {item.state !== 'idle' && <small data-activity={item.state}>{item.label}</small>}
        </button>)}
      </RowMenu>
      : <button type="button" aria-label={label} aria-description={hint} title={hint} className={styles.sessionLink}
        onClick={() => onOpen(first.id)}>{icon}</button>}
  </div>;
}
