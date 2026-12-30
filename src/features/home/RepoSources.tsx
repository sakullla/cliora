import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { navigateChoices } from '../../lib/choiceNavigation';
import styles from './RepoRows.module.css';

export type RepoSource = 'business' | 'directories';

/** The heading of the one list of places to start in. Without a business project there is nothing to switch. */
export function RepoSources({ source, counts, onChange }: { source: RepoSource; counts: Record<RepoSource, number>; onChange?: (source: RepoSource) => void }) {
  const { t } = useTranslation();
  const label = (item: RepoSource) => <>{t(onChange && item === 'directories' ? 'home.repos.directories' : 'home.repos.title')}{counts[item] > 0 && <small>{counts[item]}</small>}</>;
  if (!onChange) return <div className={styles.sources}><h2 className={styles.source} data-current><Icon name="folder" size={18} />{label(source)}</h2></div>;
  return <div className={styles.sources} role="group" aria-label={t('home.repos.sources')} onKeyDown={navigateChoices}>
    {(['business', 'directories'] as const).map((item) => {
      const button = <button type="button" className={styles.source} data-current={item === source || undefined} aria-pressed={item === source} tabIndex={item === source ? 0 : -1} onClick={() => { if (item !== source) onChange(item); }}>{label(item)}</button>;
      return item === source ? <h2 key={item}>{button}</h2> : <span key={item}>{button}</span>;
    })}
  </div>;
}
