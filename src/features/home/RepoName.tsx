import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { MatchedText } from '../../components/MatchedText';
import { displayPath } from '../../lib/paths';
import styles from './RepoRows.module.css';

/** Choosing the name prepares a draft. Only the separate launch control starts a session. */
export function RepoName({ name, path, query, current, onChoose }: {
  name: string;
  path?: string | null;
  query?: string;
  current?: boolean;
  onChoose?: () => void;
}) {
  const { t } = useTranslation();
  const text = <MatchedText text={name} query={query ?? ''} />;
  const action = onChoose && t('home.composer.choose', { name });
  const hint = [name, path && displayPath(path), action].filter(Boolean).join('\n');
  return <strong title={onChoose ? name : hint}>{onChoose
    ? <button
      type="button"
      className={styles.choose}
      title={hint}
      onClick={onChoose}
      aria-label={action}
      aria-current={current ? 'location' : undefined}
      aria-description={path ? displayPath(path) : undefined}
    >{current && <Icon name="check" size={14} />}{text}</button>
    : text}</strong>;
}
