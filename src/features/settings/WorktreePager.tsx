import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { IconButton } from '../../components/ui';
import styles from './WorktreeSettings.module.css';

export function WorktreePager({ index, pages, onChange }: { index: number; pages: number; onChange: (index: number) => void }) {
  const { t } = useTranslation();
  if (pages <= 1) return null;
  return <span className={styles.pager}>
    <IconButton size="sm" variant="ghost" title={t('settings.worktrees.prev')} aria-label={t('settings.worktrees.prev')} disabled={!index} icon={<Icon name="chevronLeft" size={14} />} onClick={() => onChange(index - 1)} />
    <span role="status">{index + 1} / {pages}</span>
    <IconButton size="sm" variant="ghost" title={t('settings.worktrees.next')} aria-label={t('settings.worktrees.next')} disabled={index >= pages - 1} icon={<Icon name="chevronRight" size={14} />} onClick={() => onChange(index + 1)} />
  </span>;
}
