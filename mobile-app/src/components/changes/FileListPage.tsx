import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import type { AcpWorktreeChanges } from '../../types/companion';
import { IconRefresh } from '../Icons';
import { Button, ListGroup, ListRow, Page, PageHeader } from '../ui';
import { splitPath } from './changesModel';
import { NotesBar, Notice, State, UndoNotice, useFileNote, type ReviewNotes } from './parts';
import { canReadAgain, useReasonText } from './text';
import type { Rewind } from './useRewind';
import { usePullToRefresh } from './usePullToRefresh';
import styles from './Changes.module.css';

type FileListPageProps = {
  changes: AcpWorktreeChanges | null;
  files: AcpWorktreeChanges['files'];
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
  changes, files, narrowed, turnUnknown, turnSettled, error, scopeSelect, noteCount, unsavedElsewhere, notes, rewind, notice, headerActions, scrollTop,
  onRefresh, onOpen, onGit, onBack,
}: FileListPageProps) {
  const { t } = useMobileI18n();
  const reasonText = useReasonText();
  const fileNote = useFileNote();
  const content = useRef<HTMLDivElement>(null);
  const pull = usePullToRefresh(content, onRefresh);
  const ready = changes !== null;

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
              {files.length > 0 && <span className={styles.muted}>{t('changes.fileCount', { count: files.length })}</span>}
            </div>
            {turnUnknown && files.length > 0 && <Notice testId="changes-turn-unknown">{t('changes.turnUnknown')}</Notice>}
            {files.length === 0 ? (
              <State
                title={turnSettled ? t('changes.turnSettled') : narrowed ? t('changes.emptyTurn') : t('changes.empty')}
                detail={turnSettled ? t('changes.turnSettledHint') : narrowed ? undefined : t('changes.emptyHint')}
                testId="changes-empty"
              />
            ) : (
              <ListGroup testId="changes-file-list" note={changes.truncated && t('changes.listTruncated', { count: files.length })}>
                {files.map((file) => {
                  const count = noteCount(file.path);
                  const extra = [
                    ...(count.unsaved ? [t('changes.noteUnsaved')] : []),
                    ...(count.total ? [count.stale ? t('changes.notesStale') : t('changes.noteCount', { count: count.total })] : []),
                  ];
                  return (
                    <ListRow
                      key={file.path}
                      title={splitPath(file.path).name}
                      note={fileNote(file.path, file.status, extra)}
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
