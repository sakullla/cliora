import { useLayoutEffect, useRef, useState } from 'react';
import { MatchedText } from '@cliora/components/MatchedText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { extractDirectoryBasename, formatToolDisplayName, type AdapterCatalogLookupInput } from '../../models/companionModels';
import type { HistorySession } from '../../types/companion';
import { useHistorySearch } from '../home/useHistorySearch';
import { ToolIcon } from '../ToolIcon';
import { Button, ListGroup, ListRow, Page, PageHeader, SearchField, Select } from '../ui';
import styles from '../NewChatSheet.module.css';

type ResumePageProps = {
  hostId: string;
  current: HistorySession | null;
  catalog?: AdapterCatalogLookupInput;
  online: boolean;
  onPick: (session: HistorySession) => void;
  onBack: () => void;
};

/** Use the same search, retry window and tool scope as history on the home page. */
export function ResumePage({ hostId, current, catalog, online, onPick, onBack }: ResumePageProps) {
  const { t, formatTimestamp } = useMobileI18n();
  const [query, setQuery] = useState('');
  const [tool, setTool] = useState('all');
  const [composing, setComposing] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const history = useHistorySearch(hostId, online, query, tool, composing);
  const items = history.items.filter(item => item.nativeId);
  const nameOf = (id: string) => formatToolDisplayName(id, catalog) || id;
  useLayoutEffect(() => { scroll.current?.scrollTo({ top: 0 }); }, [query, tool]);

  return (
    <Page testId="new-chat-sheet" scrollRef={scroll}
      header={<PageHeader title={t('newChat.resume')} onBack={onBack} backTestId="new-chat-back-btn" />}>
      <div data-testid="new-chat-resume-section">
        <div className={styles.searchBar}>
          <SearchField value={query} onChange={setQuery} label={t('newChat.searchHistory')}
            onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
            onBlur={() => setComposing(false)} testId="new-chat-resume-search" />
          {history.tools.length > 1 && (
            <Select label={t('search.tool')} value={tool}
              options={[{ value: 'all', label: t('search.allTools') }, ...history.tools.map(id => ({ value: id, label: nameOf(id) }))]}
              onChange={setTool} testId="new-chat-resume-tool" />
          )}
        </div>
        {items.length > 0 && !composing && (
          <ListGroup title={history.cached ? t('search.cached') : undefined}>
            {items.map(item => {
              const place = extractDirectoryBasename(item.cwd);
              return (
                <ListRow
                  key={JSON.stringify([item.toolId, item.id])}
                  title={<MatchedText text={item.title || item.nativeId || item.id} query={query} />}
                  note={<MatchedText text={[nameOf(item.toolId), place].filter(Boolean).join(' · ')} query={query} />}
                  icon={<ToolIcon toolId={item.toolId} size={24} />}
                  end={item.updatedAt ? formatTimestamp(item.updatedAt) : undefined}
                  current={item.nativeId === current?.nativeId && item.toolId === current.toolId}
                  onClick={() => onPick(item)}
                  testId={`new-chat-resume-item-${item.id}`}
                />
              );
            })}
          </ListGroup>
        )}
        {history.failed ? (
          <div className={styles.stack} role="alert">
            <p className={styles.empty}>{history.failed}</p>
            <Button onClick={history.retry}>{t('common.retry')}</Button>
          </div>
        ) : history.loading || composing ? (
          <p className={styles.empty} role="status">{t('common.loading')}</p>
        ) : history.more ? (
          <Button block onClick={history.loadMore} data-testid="new-chat-resume-more">{t('search.loadMore')}</Button>
        ) : history.capped ? <p className={styles.empty}>{t('search.refine')}</p>
          : !items.length && <p className={styles.empty}>{t(query.trim() ? 'chat.searchNoMatches' : 'newChat.noHistory')}</p>}
      </div>
    </Page>
  );
}
