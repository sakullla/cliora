import { useEffect, useMemo, useRef, useState } from 'react';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../../lib/backNavigation';
import { mobileApi, remoteRpc } from '../../lib/mobileClient';
import {
  extractDirectoryBasename,
  filterHistoryItems,
  formatToolDisplayName,
  type AdapterCatalogLookupInput,
} from '../../models/companionModels';
import { buildHomeList, formatListTime, matchesRow, type HomeRow } from '../../models/homeModel';
import type { AcpSessionSnapshot, HistorySession, WorkbenchSession } from '../../types/companion';
import { IconChevronLeft, IconX } from '../Icons';
import { ToolIcon } from '../ToolIcon';
import { Button, IconButton, ListGroup, ListRow, Page, Select } from '../ui';
import { HistorySheet } from './HistorySheet';
import { SessionRow } from './HomeRows';
import styles from './SearchScreen.module.css';

const TYPING_PAUSE_MS = 200;
const HISTORY_LIMIT = 50;

export type SearchState = { query: string; toolId: string };

type SearchScreenProps = {
  hostId: string;
  online: boolean;
  canResume: boolean;
  sessions: readonly AcpSessionSnapshot[];
  terminals: readonly WorkbenchSession[];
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
  online,
  canResume,
  sessions,
  terminals,
  adapterCatalog,
  search,
  onChange,
  onOpenRow,
  onResume,
  onBack,
}: SearchScreenProps) {
  const { t, locale } = useMobileI18n();
  const errorText = useErrorText();
  const { query, toolId } = search;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [history, setHistory] = useState<HistorySession[]>([]);
  const [tools, setTools] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState<HistorySession | null>(null);

  useBackHandler(BACK_PRIORITY.SESSION_SUBVIEW, true, () => {
    onBack();
    return true;
  }, { swipeBack: true, id: 'search-screen' });

  useEffect(() => {
    if (!query) inputRef.current?.focus({ preventScroll: true });
    // Only when the page opens: coming back to results must not raise the keyboard.
  }, []);

  const loaded = useRef(false);
  useEffect(() => {
    let alive = true;
    const show = (items: HistorySession[]) => {
      if (!alive) return;
      loaded.current = true;
      setHistory(items);
      setTools((known) => [...new Set([...known, ...items.map((item) => item.toolId)])]);
    };
    const fromCache = () => mobileApi.getCachedOverview(hostId).then((cached) => {
      if (cached?.host_id === hostId) show(cached.snapshot.recent_history ?? []);
    }).catch(() => {});
    setError(null);
    setLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        if (!online) {
          await fromCache();
        } else {
          const result = await remoteRpc.overviewHistoryList(
            { query: query.trim() || null, toolId: toolId === 'all' ? null : toolId, limit: HISTORY_LIMIT, offset: 0 },
            hostId,
          );
          show(result.items ?? []);
        }
      } catch (err) {
        if (!alive) return;
        if (!loaded.current) await fromCache();
        if (alive) setError(errorText(err));
      }
      if (alive) setLoading(false);
    }, loaded.current ? TYPING_PAUSE_MS : 0);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [hostId, online, query, toolId, attempt]);

  const nameOf = (id: string) => formatToolDisplayName(id, adapterCatalog) || id;

  // The desktop also searches inside messages, so only the cached list is filtered here.
  const found = useMemo(
    () => (online && !error ? history : filterHistoryItems(history, query, toolId)),
    [history, online, error, query, toolId],
  );

  /** Saved conversations that are open right now, by the id the CLI gave them. */
  const openIds = useMemo(
    () => new Map(sessions.flatMap((session) => (session.nativeSessionId ? [[session.nativeSessionId, session.id]] : []))),
    [sessions],
  );

  const open = useMemo(() => {
    if (!query.trim()) return [];
    // A word from its messages finds an open session through the history, and the session itself is shown.
    const inside = new Set(found.map((item) => item.nativeId && openIds.get(item.nativeId)).filter(Boolean));
    const list = buildHomeList({ sessions, terminals, attention: [], otherHosts: [], live: online });
    return [...list.needsYou, ...list.recent, ...list.archived].filter((row) =>
      (toolId === 'all' || row.toolId === toolId)
      && (matchesRow(row, query, nameOf(row.toolId)) || (row.kind === 'acp' && inside.has(row.sessionId))));
  }, [sessions, terminals, online, query, toolId, adapterCatalog, found, openIds]);

  const saved = useMemo(() => {
    // Without words the open sessions are not listed here, but the home page has them.
    const listed = new Set(query.trim() ? open.map((row) => row.sessionId) : openIds.values());
    return found.filter((item) => !item.nativeId || !listed.has(openIds.get(item.nativeId) ?? ''));
  }, [found, open, openIds, query]);

  const toolIds = [...new Set([...tools, ...sessions.map((session) => session.toolId), ...(toolId === 'all' ? [] : [toolId])])]
    .sort((a, b) => nameOf(a).localeCompare(nameOf(b)));

  const header = (
    <header className={styles.header}>
      <IconButton label={t('common.back')} onClick={onBack} testId="search-back-btn">
        <IconChevronLeft size={22} />
      </IconButton>
      <input
        ref={inputRef}
        type="search"
        enterKeyHint="search"
        className={styles.input}
        value={query}
        onChange={(event) => onChange({ query: event.target.value, toolId })}
        placeholder={t('search.placeholder')}
        aria-label={t('home.search')}
        data-testid="search-input"
      />
      {query && (
        <IconButton
          label={t('search.clear')}
          onClick={() => {
            onChange({ query: '', toolId });
            inputRef.current?.focus();
          }}
        >
          <IconX size={18} />
        </IconButton>
      )}
    </header>
  );

  return (
    <Page header={header} testId="search-screen">
      {toolIds.length > 1 && (
        <div><Select
          label={t('search.tool')}
          value={toolId}
          options={[{ value: 'all', label: t('search.allTools') }, ...toolIds.map((id) => ({ value: id, label: nameOf(id) }))]}
          onChange={(next) => onChange({ query, toolId: next })}
          testId="search-tool"
        /></div>
      )}
      {!online && <p className={styles.note} role="status">{t('search.offline')}</p>}
      {error && (
        <div className={styles.failed} role="status">
          <span>{t('search.failed')} {error}</span>
          <Button onClick={() => setAttempt((n) => n + 1)}>{t('common.retry')}</Button>
        </div>
      )}
      <div className={styles.results}>
        {open.length > 0 && (
          <ListGroup title={t('search.open')} testId="search-open">
            {open.map((row) => (
              <SessionRow key={row.key} row={row} adapterCatalog={adapterCatalog} onOpen={onOpenRow} />
            ))}
          </ListGroup>
        )}
        {saved.length > 0 && (
          <ListGroup title={t('search.history')} testId="search-history">
            {saved.map((item) => {
              const place = extractDirectoryBasename(item.cwd, '');
              return (
                <ListRow
                  key={item.id}
                  icon={<ToolIcon toolId={item.toolId} size={32} />}
                  title={item.title || item.nativeId || item.id}
                  note={[place, t('search.messages', { count: item.messageCount })].filter(Boolean).join(' · ')}
                  end={formatListTime(toMs(item.updatedAt), Date.now(), locale, t('home.yesterday')) || undefined}
                  onClick={() => setSelected(item)}
                  testId={`history-item-${item.id}`}
                />
              );
            })}
          </ListGroup>
        )}
        {open.length + saved.length === 0 && !error && (
          <p className={styles.empty} role="status" data-testid="search-empty">
            {loading ? t('common.loading') : t('search.empty')}
          </p>
        )}
      </div>
      <HistorySheet
        item={selected}
        hostId={hostId}
        online={online}
        canResume={canResume}
        toolName={selected ? nameOf(selected.toolId) : ''}
        onClose={() => setSelected(null)}
        onResume={onResume}
      />
    </Page>
  );
}
