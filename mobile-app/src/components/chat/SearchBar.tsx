import { useMobileI18n } from '../../i18n/mobileI18n';
import { IconChevronDown, IconChevronUp, IconX } from '../Icons';
import { IconButton } from '../ui';
import styles from './SearchBar.module.css';

/** Takes the place of the title bar, so that a search adds no second row of tools. */
export function SearchBar({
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
  query: string;
  current: number;
  total: number;
  canLoadMore: boolean;
  loading: boolean;
  onQuery: (query: string) => void;
  onStep: (delta: 1 | -1) => void;
  onLoadMore: () => void;
  onClose: () => void;
}) {
  const { t } = useMobileI18n();
  return (
    <div className={styles.bar} role="search" data-testid="chat-search-bar">
      <div className={styles.row}>
        <input
          type="search"
          className={styles.input}
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Enter') {
              event.preventDefault();
              onStep(event.shiftKey ? -1 : 1);
            } else if (event.key === 'Escape') {
              event.preventDefault();
              onClose();
            }
          }}
          placeholder={t('chat.searchPlaceholder')}
          aria-label={t('chat.search')}
          autoFocus
          data-testid="chat-search-input"
        />
        <IconButton label={t('chat.searchPrev')} disabled={total === 0} onClick={() => onStep(-1)} testId="chat-search-prev">
          <IconChevronUp size={20} />
        </IconButton>
        <IconButton label={t('chat.searchNext')} disabled={total === 0} onClick={() => onStep(1)} testId="chat-search-next">
          <IconChevronDown size={20} />
        </IconButton>
        <IconButton label={t('common.close')} onClick={onClose} testId="chat-search-close">
          <IconX size={20} />
        </IconButton>
      </div>
      {query.trim() && (
        <div className={styles.result}>
          <span role="status" data-testid="chat-search-count">
            {total > 0 ? t('chat.searchCount', { current, total }) : t('chat.searchNoMatches')}
          </span>
          {canLoadMore && (
            <button type="button" className={styles.more} disabled={loading} onClick={onLoadMore} data-testid="chat-search-load-more">
              {loading ? t('common.loading') : t('chat.searchLoadMore')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
