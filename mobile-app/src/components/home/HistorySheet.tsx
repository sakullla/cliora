import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MatchedText } from '@cliora/components/MatchedText';
import { historyQuestion, needsOriginal } from '@cliora/adapters/historyPrompts';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { remoteRpc } from '../../lib/mobileClient';
import { extractDirectoryBasename, normalizeHistoryRole } from '../../models/companionModels';
import type { HistoryDetail, HistorySession } from '../../types/companion';
import { BottomSheet } from '../BottomSheet';
import { IconChevronDown, IconChevronUp, IconSearch } from '../Icons';
import { Button, IconButton, SearchField } from '../ui';
import styles from './SearchScreen.module.css';

type HistorySheetProps = {
  item: HistorySession | null;
  hostId: string;
  online: boolean;
  canResume: boolean;
  toolName: string;
  query: string;
  onClose: () => void;
  onResume: (item: HistorySession) => void;
};

function HistoryBody({ text, query, question }: { text: string; query: string; question: string | null }) {
  const { t } = useMobileI18n();
  const [original, setOriginal] = useState(false);
  const contextHit = needsOriginal(text, question, query);
  const expanded = contextHit || original;
  return <>
    {question && <Button className={styles.original} aria-expanded={expanded}
      data-testid="history-original" disabled={contextHit} onClick={() => setOriginal(!original)}>
      {expanded ? <IconChevronUp /> : <IconChevronDown />}
      {contextHit ? t('search.historyContextHit') : original ? t('search.historyQuestion') : t('search.historyOriginal')}
    </Button>}
    <p><MatchedText text={question && !expanded ? question : text} query={query} className={styles.hit} literal /></p>
  </>;
}

/** A saved conversation to read, and the way to continue it. */
export function HistorySheet({ item, hostId, online, canResume, toolName, query, onClose, onResume }: HistorySheetProps) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const [detail, setDetail] = useState<HistoryDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const id = item?.id ?? null;
  const [term, setTerm] = useState(query);
  const [editing, setEditing] = useState(false);
  const [index, setIndex] = useState(0);
  const reading = useRef<HTMLDivElement>(null);
  const matches = useMemo(() => {
    const needle = term.trim().toLowerCase();
    return needle && detail ? detail.messages.flatMap((message, at) =>
      message.text.toLowerCase().includes(needle) ? [at] : []) : [];
  }, [term, detail]);
  const cursor = Math.min(index, matches.length - 1);
  const active = matches[cursor];

  useLayoutEffect(() => {
    if (active === undefined) return;
    const message = reading.current?.children[active];
    (message?.querySelector('mark') ?? message)?.scrollIntoView({ block: 'center' });
  }, [active, detail, term]);

  function step(delta: number) {
    if (matches.length > 0) setIndex((cursor + matches.length + delta) % matches.length);
  }

  useEffect(() => {
    setDetail(null);
    setError(null);
    if (!id || !online) return;
    let alive = true;
    // A source other than "local" would be read as an SSH target; these records come from the desktop itself.
    remoteRpc.overviewHistoryDetail(id, null, hostId).then(
      (next) => { if (alive) setDetail(next); },
      (err) => { if (alive) setError(errorText(err)); },
    );
    return () => { alive = false; };
  }, [id, hostId, online, attempt]);

  const blocked = !online ? t('search.resumeOffline')
    : !canResume ? t('search.resumeReadonly')
      : (item && !item.nativeId) || detail?.resumeBlock === 'missing_id' ? t('search.resumeNoId')
        : detail?.resumeBlock === 'source_unreadable' ? t('search.resumeUnreadable') : null;

  return (
    <BottomSheet
      open={Boolean(item)}
      onClose={onClose}
      title={item?.title || t('search.history')}
      subtitle={[toolName, extractDirectoryBasename(item?.cwd, '')].filter(Boolean).join(' · ')}
      tall
      testId="history-detail-sheet"
      headerAction={!!detail?.messages.length && (
        <IconButton label={t(editing ? 'search.hideFind' : 'chat.search')} onClick={() => setEditing(value => !value)} testId="history-find">
          <IconSearch size={20} />
        </IconButton>
      )}
      footer={blocked ? <p className={styles.note} data-testid="history-restore-blocked">{blocked}</p> : (
        <Button
          variant="primary"
          block
          disabled={!detail}
          onClick={() => {
            if (!item || !detail) return;
            onClose();
            onResume(detail.effectiveCwd ? { ...item, cwd: detail.effectiveCwd } : item);
          }}
          data-testid="history-restore-btn"
        >
          {t('search.resume')}
        </Button>
      )}
    >
      {detail && detail.messages.length > 0 ? (
        <>
          {(editing || matches.length > 0) && <div className={styles.find}>
            {editing ? (
              <SearchField label={t('chat.searchPlaceholder')} value={term} autoFocus testId="history-query"
                onChange={value => { setTerm(value); setIndex(0); }}
                onKeyDown={event => {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    setEditing(false);
                  } else if (event.key === 'Enter') {
                    event.preventDefault();
                    step(event.shiftKey ? -1 : 1);
                  }
                }} />
            ) : <span className={styles.term}>{term}</span>}
            <span role="status" className={styles.matchCount} data-testid="history-matches">
              {term.trim() && t('chat.searchCount', { current: cursor + 1, total: matches.length })}
            </span>
            <IconButton label={t('chat.searchPrev')} onClick={() => step(-1)} disabled={matches.length < 2} testId="history-previous">
              <IconChevronUp size={20} />
            </IconButton>
            <IconButton label={t('chat.searchNext')} onClick={() => step(1)} disabled={matches.length < 2} testId="history-next">
              <IconChevronDown size={20} />
            </IconButton>
          </div>}
          <div ref={reading} className={styles.messages} data-testid="history-messages">
            {detail.messages.map((message, at) => {
              const role = normalizeHistoryRole(message.role);
              return (
                <div key={message.id} className={styles.message} data-role={role} data-active={at === active || undefined}>
                  <span>{t(`search.role.${role}`)}</span>
                  <HistoryBody text={message.text} query={term}
                    question={role === 'user' && item ? historyQuestion(item.toolId, message.text) : null} />
                </div>
              );
            })}
          </div>
        </>
      ) : error ? (
        <div className={styles.failed} role="alert">
          <span>{error}</span>
          <Button onClick={() => setAttempt(n => n + 1)}>{t('common.retry')}</Button>
        </div>
      ) : online && (
        <p className={styles.empty} role="status">{detail ? t('search.noMessages') : t('common.loading')}</p>
      )}
    </BottomSheet>
  );
}
