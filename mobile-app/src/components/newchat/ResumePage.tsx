import { useEffect, useState } from 'react';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { remoteRpc } from '../../lib/mobileClient';
import { extractDirectoryBasename } from '../../models/companionModels';
import type { HistorySession } from '../../types/companion';
import { ToolIcon } from '../ToolIcon';
import { Button, ListRow, Page, PageHeader } from '../ui';
import styles from '../NewChatSheet.module.css';

type ResumePageProps = {
  hostId: string;
  currentId: string | null;
  onPick: (session: HistorySession) => void;
  onBack: () => void;
};

/** Saved sessions that can be continued. Reading them is left to the search on the home page. */
export function ResumePage({ hostId, currentId, onPick, onBack }: ResumePageProps) {
  const { t, formatTimestamp } = useMobileI18n();
  const errorText = useErrorText();
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<HistorySession[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let alive = true;
    setState('loading');
    const timer = window.setTimeout(() => {
      void remoteRpc
        .overviewHistoryList({ query: query.trim() || null, limit: 30, offset: 0 }, hostId)
        .then((res) => {
          if (!alive) return;
          setItems((res.items ?? []).filter((item) => Boolean(item.nativeId)));
          setState('ready');
        })
        .catch((err) => {
          if (!alive) return;
          setError(errorText(err));
          setState('failed');
        });
    }, query ? 250 : 0);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [hostId, query, retry]);

  return (
    <Page
      testId="new-chat-sheet"
      header={<PageHeader title={t('newChat.resume')} onBack={onBack} backTestId="new-chat-back-btn" />}
    >
      <div data-testid="new-chat-resume-section">
        <div className={styles.searchBar}>
          <input
            type="search"
            className={styles.field}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('newChat.searchHistory')}
            aria-label={t('newChat.searchHistory')}
            data-testid="new-chat-resume-search"
          />
        </div>
        {state === 'failed' ? (
          <div className={styles.stack} role="alert">
            <p className={styles.empty}>{error}</p>
            <Button onClick={() => setRetry((n) => n + 1)}>{t('common.retry')}</Button>
          </div>
        ) : state === 'loading' && items.length === 0 ? (
          <p className={styles.empty} role="status">{t('common.loading')}</p>
        ) : items.length === 0 ? (
          <p className={styles.empty}>{t('newChat.noHistory')}</p>
        ) : (
          items.map((item) => (
            <ListRow
              key={item.id}
              title={item.title || item.nativeId}
              note={extractDirectoryBasename(item.cwd)}
              icon={<ToolIcon toolId={item.toolId} size={24} />}
              end={item.updatedAt ? formatTimestamp(item.updatedAt) : undefined}
              current={item.nativeId === currentId}
              onClick={() => onPick(item)}
              testId={`new-chat-resume-item-${item.id}`}
            />
          ))
        )}
      </div>
    </Page>
  );
}
