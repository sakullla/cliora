import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { MatchedText } from '@cliora/components/MatchedText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import type { AcpWorktreeChanges } from '../../types/companion';
import { IconRefresh } from '../Icons';
import { Button, ListGroup, ListRow, Page, PageHeader, SearchField } from '../ui';
import { splitPath } from './changesModel';
import { NotesBar, Notice, State, UndoNotice, useFileNote, type ReviewNotes } from './parts';
import { canReadAgain, useReasonText } from './text';
import type { Rewind } from './useRewind';
import { usePullToRefresh } from './usePullToRefresh';
import styles from './Changes.module.css';

export type FileFilter = { query: string; noted: boolean };

type FileListPageProps = {
  changes: AcpWorktreeChanges | null;
  files: AcpWorktreeChanges['files'];
  total: number;
  hasNotes: boolean;
  filter: FileFilter;
  onFilter: (filter: FileFilter) => void;
  /** The scope hides files, so the counts of the whole working tree do not fit. */
  narrowed: boolean;
  /** Only this turn was asked for, and its files are not known. */
  turnUnknown: boolean;
  /** This turn changed files, and none of them is uncommitted now. */
  turnSettled: boolean;
  error: string | null;
  scopeSelect: ReactNode;
  noteCount: (path: string) => { total: number; stale: boolean; unsaved: boolean };
  /** Files that are not in the list and hold a note nobody saved. */
  unsavedElsewhere: readonly string[];
  notes: ReviewNotes;
  rewind: Rewind;
  notice: string | null;
  headerActions: ReactNode;
  scrollTop: RefObject<number>;
  onRefresh: () => Promise<unknown>;
  onOpen: (path: string) => void;
  onGit: () => void;
  onBack: () => void;
};

export function LineCounts({ added, removed }: { added: number | null; removed: number | null }) {
  if (!added && !removed) return null;
  return (
    <span className={styles.counts}>
      {Boolean(added) && <span className={styles.added}>+{added}</span>}
      {Boolean(removed) && <span className={styles.removed}>−{removed}</span>}
    </span>
  );
}

export function FileListPage({
  total, hasNotes, filter, onFilter,
  changes, files, narrowed, turnUnknown, turnSettled, error, scopeSelect, noteCount, unsavedElsewhere, notes, rewind, notice, headerActions, scrollTop,
  onRefresh, onOpen, onGit, onBack,
}: FileListPageProps) {
  const { t } = useMobileI18n();
  const reasonText = useReasonText();
  const fileNote = useFileNote();
  const content = useRef<HTMLDivElement>(null);
  const pull = usePullToRefresh(content, onRefresh);
  const ready = changes !== null;
  const highlight = filter.query.replace(/[\\/]+/g, ' ').trim();
  const filtered = Boolean(filter.noted || filter.query.trim());
  const showFilters = total > 5 || hasNotes || filter.noted || Boolean(filter.query);
  const update = (next: FileFilter) => {
    const scroller = content.current?.parentElement;
    if (scroller) scroller.scrollTop = 0;
    onFilter(next);
  };
  // Unknown line counts must not contribute a false zero to a total.
  const totals = !narrowed && !changes?.truncated && files.length > 0
    && files.every(file => file.additions != null && file.deletions != null)
    ? files.reduce((sum, file) => ({
      added: sum.added + file.additions!, removed: sum.removed + file.deletions!,
    }), { added: 0, removed: 0 }) : null;

  // Coming back from a file continues where the list was left.
  useLayoutEffect(() => {
    const scroller = content.current?.parentElement;
    if (!scroller || !ready) return;
    scroller.scrollTop = scrollTop.current;
    return () => { scrollTop.current = scroller.scrollTop; };
  }, [ready, scrollTop]);

  const retry = (
    <Button onClick={() => void onRefresh()} data-testid="changes-retry-btn">{t('common.retry')}</Button>
  );

  return (
    <Page
      testId="changes-files-view"
      header={(
        <PageHeader
          title={t('changes.title')}
          onBack={onBack}
          backTestId="changes-back-btn"
          actions={(
            <>
              <button type="button" className={styles.headerText} onClick={onGit} data-testid="changes-tab-git">Git</button>
              {headerActions}
            </>
          )}
        />
      )}
      footer={(notes.sendable > 0 || notes.stale > 0 || rewind.lastUndo) && (
        <>
          <UndoNotice rewind={rewind} />
          <NotesBar notes={notes} testId="changes-add-draft-btn" />
        </>
      )}
    >
      <div ref={content}>
        {pull.height > 0 && (
          <div className={styles.pull} style={{ height: pull.height }} role="status" data-testid="changes-pull">
            <IconRefresh size={16} />
            {pull.refreshing ? t('common.refreshing') : pull.ready ? t('changes.pullRelease') : t('changes.pullMore')}
          </div>
        )}
        {notice && <Notice>{notice}</Notice>}
        {error && changes && <Notice tone="danger" action={retry} testId="changes-error">{error}</Notice>}

        {unsavedElsewhere.length > 0 && (
          <ListGroup title={t('changes.unsavedNotes')} testId="changes-unsaved-notes">
            {unsavedElsewhere.map((path) => (
              <ListRow
                key={path}
                title={splitPath(path).name}
                note={fileNote(path, '')}
                onClick={() => onOpen(path)}
                testId={`changes-file-${path}`}
              />
            ))}
          </ListGroup>
        )}
        {!changes ? (
          error
            ? <State title={t('changes.loadFailed')} detail={error} action={retry} testId="changes-error" />
            : <State title={t('common.loading')} />
        ) : !changes.available ? (
          <State title={reasonText(changes.reason, 'directory')} action={canReadAgain(changes.reason) && retry} testId="changes-unavailable" />
        ) : (
          <>
            <div className={styles.scopeRow}>
              {scopeSelect}
              {total > 0 && (
                <div className={styles.fileSummary} role="status" data-testid="changes-summary">
                  {filtered ? t('changes.filtered', { count: files.length, total }) : t('changes.fileCount', { count: total })}
                  {totals && <LineCounts {...totals} />}
                </div>
              )}
            </div>
            {showFilters && total > 0 && (
              <div className={styles.filters}>
                <SearchField
                  label={t('changes.filterFiles')}
                  value={filter.query}
                  testId="changes-filter"
                  onChange={query => update({ ...filter, query })}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && files.length === 1) {
                      event.preventDefault();
                      onOpen(files[0].path);
                    }
                  }}
                />
                {(hasNotes || filter.noted) && (
                  <button
                    type="button"
                    className={styles.noted}
                    aria-pressed={filter.noted}
                    onClick={() => update({ ...filter, noted: !filter.noted })}
                    data-testid="changes-noted"
                  >{t('changes.withNotes')}</button>
                )}
              </div>
            )}
            {turnUnknown && files.length > 0 && <Notice testId="changes-turn-unknown">{t('changes.turnUnknown')}</Notice>}
            {!files.length && total > 0 ? (
              <State
                title={t('changes.noMatch')}
                detail={changes.truncated && t('changes.listTruncated', { count: changes.files.length })}
                action={<Button onClick={() => update({ query: '', noted: false })}>{t('changes.clearFilters')}</Button>}
                testId="changes-filter-empty"
              />
            ) : files.length === 0 ? (
              <State
                title={turnSettled ? t('changes.turnSettled') : narrowed ? t('changes.emptyTurn') : t('changes.empty')}
                detail={turnSettled ? t('changes.turnSettledHint') : narrowed ? undefined : t('changes.emptyHint')}
                testId="changes-empty"
              />
            ) : (
              <ListGroup testId="changes-file-list" note={changes.truncated && t('changes.listTruncated', { count: changes.files.length })}>
                {files.map((file) => {
                  const count = noteCount(file.path);
                  const extra = [
                    ...(count.unsaved ? [t('changes.noteUnsaved')] : []),
                    ...(count.total ? [count.stale ? t('changes.notesStale') : t('changes.noteCount', { count: count.total })] : []),
                    ...(file.oldPath ? [file.oldPath.replaceAll('\\', '/')] : []),
                  ];
                  const note = fileNote(file.path, file.status, extra);
                  return (
                    <ListRow
                      key={file.path}
                      title={<MatchedText text={splitPath(file.path).name} query={highlight} />}
                      wrapTitle={Boolean(highlight)}
                      note={note && <MatchedText text={note} query={highlight} />}
                      wrapNote={Boolean(highlight || file.oldPath)}
                      end={!narrowed && <LineCounts added={file.additions} removed={file.deletions} />}
                      onClick={() => onOpen(file.path)}
                      testId={`changes-file-${file.path}`}
                    />
                  );
                })}
              </ListGroup>
            )}
          </>
        )}
      </div>
    </Page>
  );
}
