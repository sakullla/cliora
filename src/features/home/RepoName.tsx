import { useTranslation } from 'react-i18next';
import { displayPath } from '../../lib/paths';
import styles from './RepoRows.module.css';

/** Choosing the name prepares a draft. Only the separate launch control starts a session. */
export function RepoName({ name, path, onChoose }: { name: string; path?: string | null; onChoose?: () => void }) {
  const { t } = useTranslation();
  const action = onChoose && t('home.composer.choose', { name });
  const hint = [name, path && displayPath(path), action].filter(Boolean).join('\n');
  return <strong title={onChoose ? name : hint}>{onChoose
    ? <button
      type="button"
      className={styles.choose}
      title={hint}
      onClick={onChoose}
      aria-label={action}
      aria-description={path ? displayPath(path) : undefined}
    >{name}</button>
    : name}</strong>;
}
