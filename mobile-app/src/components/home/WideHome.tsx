import { useEffect } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import type { HomeList } from '../../models/homeModel';
import { IconBrandLeaf } from '../Icons';
import styles from './WideHome.module.css';

/** The left column already owns navigation. Keep its selection empty until the user picks a session. */
export function WideHome({ name, online, list, onSearch }: {
  name?: string;
  online: boolean;
  list: HomeList;
  onSearch: () => void;
}) {
  const { t } = useMobileI18n();
  const waiting = list.needsYou.reduce((sum, row) => sum + row.count, list.secrets.length);
  const hasRows = Boolean(waiting || list.recent.length);
  useEffect(() => {
    if (!name) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.defaultPrevented || event.isComposing || event.keyCode === 229
        || event.ctrlKey || event.metaKey || event.altKey || document.querySelector('[aria-modal="true"]')) return;
      if (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.closest('input,textarea,select'))) return;
      event.preventDefault();
      onSearch();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [name, onSearch]);
  return (
    <section className={styles.canvas} data-toast-room data-testid="wide-empty-canvas">
      <div className={styles.hint}>
        <IconBrandLeaf size={72} />
        <h2>{t(hasRows ? 'home.wideEmpty' : 'home.noConversations')}</h2>
        {name && (
          <p className={styles.computer}>
            <span data-online={online || undefined} />
            {name} · {t(online ? 'home.switchOnline' : 'home.switchOffline')}
          </p>
        )}
        {waiting > 0 && <p className={styles.waiting}>{t('home.waitingCount', { count: waiting })}</p>}
        {name && <p className={styles.shortcut}><kbd>/</kbd> {t('search.placeholder')}</p>}
      </div>
    </section>
  );
}
