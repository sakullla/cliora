import { useMobileI18n } from '../../i18n/mobileI18n';
import { IconChevronDown, IconChevronUp, IconX } from '../Icons';
import { IconButton } from './Page';
import { SearchField } from './SearchField';
import styles from './SearchBar.module.css';

/** Takes the place of the title bar, so that a search adds no second row of tools. */
export function SearchBar({
  target = 'chat',
  query,
  current,
  total,
  canLoadMore,
  loading,
  onQuery,
  onStep,
  onLoadMore,
  onClose,
}: {
  target?: 'chat' | 'diff';
  query: string;
  current: number;
  total: number;
  canLoadMore?: boolean;
  loading?: boolean;
  onQuery: (query: string) => void;
  onStep: (delta: 1 | -1) => void;
  onLoadMore?: () => void;
  onClose: () => void;
}) {
  const { t } = useMobileI18n();
  return (
    <div className={styles.bar} data-testid={`${target}-search-bar`}>
      <div className={styles.row}>
        <SearchField
          value={query}
          onChange={onQuery}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Enter' || event.key === 'F3') {
              event.preventDefault();
              onStep(event.shiftKey ? -1 : 1);
            } else if (event.key === 'Escape') {
              event.preventDefault();
              onClose();
            }
          }}
          placeholder={target === 'diff' ? t('changes.find') : t('chat.searchPlaceholder')}
          label={target === 'diff' ? t('changes.find') : t('chat.search')}
          autoFocus
          testId={`${target}-search-input`}
        />
        <IconButton label={t('chat.searchPrev')} disabled={total === 0} onClick={() => onStep(-1)} testId={`${target}-search-prev`}>
          <IconChevronUp size={20} />
        </IconButton>
        <IconButton label={t('chat.searchNext')} disabled={total === 0} onClick={() => onStep(1)} testId={`${target}-search-next`}>
          <IconChevronDown size={20} />
        </IconButton>
        <IconButton label={t('common.close')} onClick={onClose} testId={`${target}-search-close`}>
          <IconX size={20} />
        </IconButton>
      </div>
      {query.trim() && (
        <div className={styles.result}>
          <span role="status" data-testid={`${target}-search-count`}>
            {total > 0 ? t(target === 'diff' ? 'changes.matchingLines' : 'chat.matchedSections', { current, total }) : t('chat.searchNoMatches')}
          </span>
          {canLoadMore && onLoadMore && (
            <button type="button" className={styles.more} disabled={loading} onClick={onLoadMore} data-testid="chat-search-load-more">
              {loading ? t('common.loading') : t('chat.searchLoadMore')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
