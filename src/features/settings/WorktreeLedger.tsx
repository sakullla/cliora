import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { MatchedText, matchesWords, searchWords } from '../../components/MatchedText';
import { Button, IconButton, SearchField, Segmented, StatePanel } from '../../components/ui';
import { native } from '../../lib/native';
import { displayPath, distinctPaths } from '../../lib/paths';
import type { WorkbenchSession, WorktreeLedgerEntry } from '../../types/launch';
import { useWorktreeCleanup } from '../sessions/useWorktreeCleanup';
import { useLiveSessions } from '../sessions/liveSessions';
import { occupiedWorktrees } from './worktreeRows';
import { WorktreePager } from './WorktreePager';
import styles from './WorktreeSettings.module.css';

type Row = WorktreeLedgerEntry;
type Filter = 'all' | 'used' | 'missing';
const PAGE_SIZE = 10;

export function WorktreeLedger() {
  const { t } = useTranslation();
  const live = useLiveSessions('local');
  const [entries, setEntries] = useState<Row[]>([]);
  const [sessions, setSessions] = useState<WorkbenchSession[]>([]);
  const [refreshing, setRefreshing] = useState(true);
  const [readError, setReadError] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [page, setPage] = useState(0);
  const section = useRef<HTMLElement>(null);
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const epoch = ++request.current;
    setRefreshing(true);
    const [ledger, running] = await Promise.allSettled([native.listWorktreeLedger(), native.listWorkbenchSessions()]);
    if (epoch !== request.current) return;
    const records = ledger.status === 'fulfilled' && Array.isArray(ledger.value) ? ledger.value : null;
    const active = running.status === 'fulfilled' && Array.isArray(running.value) ? running.value : null;
    if (records) setEntries(records);
    if (active) setSessions(active);
    setReadError(!records ? t('settings.worktrees.ledgerReadFailed') : !active ? t('settings.worktrees.sessionsFailed') : '');
    setRefreshing(false);
  }, [t]);

  useEffect(() => {
    void refresh();
    return () => { request.current++; };
  }, [refresh]);

  const used = useMemo(() => occupiedWorktrees(entries, sessions, live.map(row => row.directory)), [entries, sessions, live]);
  const labels = useMemo(() => distinctPaths(entries.map(row => row.mainCheckout)), [entries]);
  const paths = useMemo(() => distinctPaths(entries.map(row => row.worktreePath)), [entries]);
  const words = useMemo(() => searchWords(query.replace(/\\/g, '/')), [query]);
  const matches = useMemo(() => entries.filter(row =>
    matchesWords(words, row.branch, displayPath(row.worktreePath).replace(/\\/g, '/'), displayPath(row.mainCheckout).replace(/\\/g, '/'))
  ), [entries, words]);
  const active = matches.filter(row => used.has(row.worktreePath));
  const missing = matches.filter(row => row.missing && !used.has(row.worktreePath));
  const visible = filter === 'used' ? active : filter === 'missing' ? missing : matches;
  const pages = Math.ceil(visible.length / PAGE_SIZE);
  const index = Math.max(0, Math.min(pages - 1, page));
  const rows = visible.slice(index * PAGE_SIZE, (index + 1) * PAGE_SIZE);
  const filtered = entries.length >= 6 || !!query || filter !== 'all';
  const cleanup = useWorktreeCleanup(refresh, live.map(session => ({ id: session.id, label: session.title })));
  const locked = refreshing || !!readError || cleanup.busy;

  function changePage(next: number) {
    setPage(next);
    section.current?.scrollIntoView({ block: 'start' });
  }

  return <section className="settings-group" id="settings-worktree-ledger" ref={section} aria-labelledby="worktree-ledger-title">
    <div className={'setting-intro ' + styles.introRow} data-solid-sticky="">
      <h2 id="worktree-ledger-title">{t('settings.worktrees.ledgerTitle')}{!!entries.length && <em className={styles.count}>{filtered && visible.length !== entries.length ? visible.length + ' / ' : ''}{entries.length}</em>}</h2>
      {filtered && <SearchField size="sm" type="search" className={styles.search} pageSearch value={query}
        label={t('settings.worktrees.ledgerFilter')} placeholder={t('settings.worktrees.ledgerFilter')} onChange={next => { setQuery(next); setPage(0); }} />}
      <WorktreePager index={index} pages={pages} onChange={changePage} />
      <IconButton size="sm" variant="ghost" title={t('settings.worktrees.ledgerRefresh')} aria-label={t('settings.worktrees.ledgerRefresh')}
        disabled={refreshing || cleanup.busy} onClick={() => void refresh()} icon={<Icon name="refresh" size={14} />} />
      {(filtered || missing.length > 1) && <div className={styles.filter}>
        {filtered && <Segmented<Filter> size="sm" value={filter} label={t('settings.worktrees.status')} onChange={next => { setPage(0); setFilter(next); }}
          options={[
            { value: 'all', label: t('settings.worktrees.all'), count: matches.length },
            { value: 'used', label: t('settings.worktrees.ledgerInUse'), count: active.length },
            { value: 'missing', label: t('settings.worktrees.missing'), count: missing.length },
          ]} />}
        {filter !== 'used' && missing.length > 1 && <Button variant="ghost" size="sm" disabled={locked} icon={<Icon name="trash" size={14} />}
          data-remove-missing="" onClick={() => cleanup.confirmMissing(missing)}>
          {t('settings.worktrees.ledgerForgetMissing', { count: missing.length })}
        </Button>}
      </div>}
    </div>
    {readError && <StatePanel layout="inline" state="error" title={readError} action={<Button size="sm" disabled={refreshing} onClick={() => void refresh()}>{t('settings.worktrees.retryRead')}</Button>} />}
    {!entries.length ? refreshing ? <StatePanel layout="inline" state="loading" title={t('settings.worktrees.loading')} />
      : !readError && <StatePanel layout="inline" state="empty" icon="gitWorktree" title={t('settings.worktrees.ledgerEmpty')} />
      : !rows.length ? <StatePanel layout="inline" state="no-results" title={t('settings.worktrees.noMatch')}
        action={<Button size="sm" variant="ghost" onClick={() => { setQuery(''); setFilter('all'); setPage(0); }}>{t('settings.worktrees.reset')}</Button>} />
      : <>
        <p className={styles.explanation}>{t('settings.worktrees.ledgerDescription')}</p>
        <ul className={styles.list} aria-label={t('settings.worktrees.ledgerTitle')} aria-busy={refreshing}>
          {rows.map(row => {
            const occupied = used.has(row.worktreePath);
            const heading = labels.get(row.mainCheckout) || displayPath(row.mainCheckout);
            return <li className={styles.row} key={row.worktreePath} data-worktree-entry="" data-missing={row.missing || undefined}>
              <Icon name="gitWorktree" size={16} />
              <span className={styles.rowMain}>
                <strong title={row.branch}><MatchedText query={query} text={row.branch} /></strong>
                <small title={displayPath(row.mainCheckout) + '\n' + displayPath(row.worktreePath)}>
                  <MatchedText query={query} text={heading} /> · <MatchedText query={query} text={paths.get(row.worktreePath) ?? displayPath(row.worktreePath)} />
                </small>
              </span>
              {occupied ? <span className={styles.used} title={t('settings.worktrees.ledgerInUseHint')}>{t('settings.worktrees.ledgerInUse')}</span> : <>
                {row.missing && <span className={styles.missing} title={t('sessions.worktreeMissingHint')}>{t('settings.worktrees.ledgerMissing')}</span>}
                <Button size="sm" variant="ghost" disabled={locked} icon={<Icon name={row.missing ? 'close' : 'trash'} size={13} />}
                  aria-label={t(row.missing ? 'settings.worktrees.ledgerForgetAria' : 'settings.worktrees.ledgerCleanAria', { branch: row.branch })}
                  onClick={() => void cleanup.inspect(row)}>
                  {t(row.missing ? 'settings.worktrees.ledgerForget' : 'settings.worktrees.ledgerClean')}
                </Button>
              </>}
            </li>;
          })}
        </ul>
      </>}
    {cleanup.dialog}
  </section>;
}
