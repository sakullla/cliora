import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MatchedText } from '@cliora/components/MatchedText';
import { useHistorySearch } from './useHistorySearch';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../../lib/backNavigation';
import {
  extractDirectoryBasename,
  formatToolDisplayName,
  type AdapterCatalogLookupInput,
} from '../../models/companionModels';
import { formatListTime, matchesRow, type HomeList, type HomeRow } from '../../models/homeModel';
import type { AcpSessionSnapshot, HistorySession } from '../../types/companion';
import { IconChevronLeft } from '../Icons';
import { ToolIcon } from '../ToolIcon';
import { Button, IconButton, ListGroup, ListRow, Page, SearchField, Select } from '../ui';
import { HistorySheet } from './HistorySheet';
import { SessionRow } from './HomeRows';
import styles from './SearchScreen.module.css';

export type SearchState = { query: string; toolId: string; scope?: 'all' | 'open' | 'history'; scroll?: number };

type SearchScreenProps = {
  hostId: string;
  /** Set while all computers are listed: the name of the one whose history is searched. */
  historyOf?: string | null;
  online: boolean;
  canResume: boolean;
  sessions: readonly AcpSessionSnapshot[];
  homeList: HomeList;
  adapterCatalog?: AdapterCatalogLookupInput;
  /** Held by the app, so that opening a result and coming back keeps what was typed. */
  search: SearchState;
  onChange: (next: SearchState) => void;
  onOpenRow: (row: HomeRow) => void;
  onResume: (item: HistorySession) => void;
  onBack: () => void;
};

const toMs = (time: number | null) => (time && time < 1e12 ? time * 1000 : time);

/** Finds open sessions and the saved history of the desktop. Offline it searches the last synced history. */
export function SearchScreen({
  hostId,
  historyOf = null,
  online,
  canResume,
  sessions,
  homeList,
  adapterCatalog,
  search,
  onChange,
  onOpenRow,
  onResume,
  onBack,
}: SearchScreenProps) {
  const { t, locale } = useMobileI18n();
  const { query, toolId, scope = 'all' } = search;
  const [composing, setComposing] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const showHistory = scope !== 'open' || !!query.trim();
  const history = useHistorySearch(hostId, online, query, toolId, composing || !showHistory);
  useLayoutEffect(() => {
    if (scroll.current) scroll.current.scrollTop = search.scroll ?? 0;
  }, [query, scope, toolId, search.scroll]);
  const found = history.items;
  const [selected, setSelected] = useState<HistorySession | null>(null);

  useBackHandler(BACK_PRIORITY.SESSION_SUBVIEW, true, () => {
    onBack();
    return true;
  }, { swipeBack: true, id: 'search-screen' });

  const nameOf = (id: string) => formatToolDisplayName(id, adapterCatalog) || id;

  const keyFor = (tool: string, nativeId: string) => JSON.stringify([tool, nativeId]);
  const openIds = useMemo(
    () => new Map(sessions.flatMap(session => session.nativeSessionId
      ? [[keyFor(session.toolId, session.nativeSessionId), session.id] as const] : [])),
    [sessions],
  );
  const showOpen = scope !== 'history';

  const open = useMemo(() => {
    if (!showOpen) return [];
    // A body match may point to a session already open. Native IDs are unique within one CLI.
    const inside = new Set(found.map(item => item.nativeId && openIds.get(keyFor(item.toolId, item.nativeId))).filter(Boolean));
    return [...homeList.needsYou, ...homeList.recent, ...homeList.archived].filter(row =>
      (!row.otherHost || (historyOf !== null && !row.offline)) && (toolId === 'all' || row.toolId === toolId)
      && (matchesRow(row, query, nameOf(row.toolId)) || (row.kind === 'acp' && !row.otherHost && inside.has(row.sessionId))));
  }, [homeList, historyOf, query, toolId, adapterCatalog, found, openIds, showOpen]);

  const saved = useMemo(() => {
    if (scope === 'open') return [];
    if (scope === 'history') return found;
    return found.filter(item => !item.nativeId || !openIds.has(keyFor(item.toolId, item.nativeId)));
  }, [found, openIds, scope]);

  const toolIds = [...new Set([
    ...history.tools, ...sessions.map(session => session.toolId),
    ...homeList.recent.map(row => row.toolId), ...homeList.needsYou.flatMap(row => row.otherHost && historyOf === null ? [] : [row.toolId]),
    ...(toolId === 'all' ? [] : [toolId]),
  ].filter(Boolean))].sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  const loading = showHistory && (history.loading || composing);
  const failed = showHistory && history.failed;
  const activeFilters = !!query || scope !== 'all' || toolId !== 'all';

  const header = (
    <header className={styles.header}>
      <IconButton label={t('common.back')} onClick={onBack} testId="search-back-btn">
        <IconChevronLeft size={22} />
      </IconButton>
      <SearchField
        value={query}
        label={t('home.search')}
        placeholder={t('search.placeholder')}
        autoFocus={!query && search.scroll === undefined}
        onChange={next => onChange({ ...search, scroll: undefined, query: next })}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onBlur={() => setComposing(false)}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onBack();
          }
        }}
        testId="search-input"
      />
    </header>
  );

  return (
    <Page header={header} scrollRef={scroll} testId="search-screen">
      <div className={styles.filters}>
        <Select
          label={t('search.scope')}
          value={scope}
          options={[
            { value: 'all', label: t('search.all') },
            { value: 'open', label: t('search.open') },
            { value: 'history', label: t('search.history') },
          ]}
          onChange={next => onChange({ ...search, scroll: undefined, scope: next })}
          testId="search-scope"
        />
        {toolIds.length > 1 && (
          <Select
            label={t('search.tool')}
            value={toolId}
            options={[{ value: 'all', label: t('search.allTools') }, ...toolIds.map(id => ({ value: id, label: nameOf(id) }))]}
            onChange={next => onChange({ ...search, scroll: undefined, toolId: next })}
            testId="search-tool"
          />
        )}
      </div>
      {historyOf !== null && scope !== 'open' && (
        <p className={styles.note} data-testid="search-history-of">{t('search.historyOf', { name: historyOf })}</p>
      )}
      {!online && showHistory && <p className={styles.note} role="status">{t('search.offline')}</p>}
      <div className={styles.results} aria-busy={loading}>
        {open.length > 0 && (
          <ListGroup inset title={t('search.open')} count={String(open.length)} testId="search-open">
            {open.map(row => (
              <SessionRow key={row.key} row={row} query={query} adapterCatalog={adapterCatalog} onOpen={item => {
                onChange({ ...search, scroll: scroll.current?.scrollTop });
                onOpenRow(item);
              }} />
            ))}
          </ListGroup>
        )}
        {saved.length > 0 && (
          <ListGroup inset title={t(history.cached ? 'search.cached' : 'search.history')} count={String(saved.length)} testId="search-history">
            {saved.map(item => {
              const place = extractDirectoryBasename(item.cwd, '');
              return (
                <ListRow
                  key={keyFor(item.toolId, item.id)}
                  icon={<ToolIcon toolId={item.toolId} size={32} />}
                  title={<MatchedText text={item.title || item.nativeId || item.id} query={query} />}
                  note={<MatchedText text={[place, t('search.messages', { count: item.messageCount })].filter(Boolean).join(' · ')} query={query} />}
                  end={formatListTime(toMs(item.updatedAt), Date.now(), locale, t('home.yesterday')) || undefined}
                  onClick={() => setSelected(item)}
                  testId={`history-item-${item.id}`}
                />
              );
            })}
          </ListGroup>
        )}
        {failed ? (
          <div className={styles.failed} role="alert">
            <span>{t('search.failed')} {failed}</span>
            <Button onClick={history.retry}>{t('common.retry')}</Button>
          </div>
        ) : showHistory && history.more ? (
          <div className={styles.more}>
            <Button block disabled={loading} onClick={history.loadMore} data-testid="history-load-more">
              {t(loading ? 'common.loading' : 'search.loadMore')}
            </Button>
          </div>
        ) : loading ? (
          <p className={styles.empty} role="status">{t('common.loading')}</p>
        ) : open.length + saved.length === 0 && (
          <div className={styles.empty} role="status" data-testid="search-empty">
            <p>{t('search.empty')}</p>
            {activeFilters && <Button onClick={() => onChange({ query: '', toolId: 'all' })}>{t('search.reset')}</Button>}
          </div>
        )}
        {showHistory && history.capped && <p className={styles.note}>{t('search.refine')}</p>}
      </div>
      <HistorySheet
        key={selected?.id}
        item={selected}
        hostId={hostId}
        online={online}
        canResume={canResume}
        query={query.trim()}
        toolName={selected ? nameOf(selected.toolId) : ''}
        onClose={() => setSelected(null)}
        onResume={onResume}
      />
    </Page>
  );
}
