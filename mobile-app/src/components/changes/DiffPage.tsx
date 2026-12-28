import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  addDiffComment,
  commentsForPath,
  type AcpDiffComment,
} from '@cliora/features/sessions/acp/diffCommentsModel';
import { extractDiffHunks } from '@cliora/features/sessions/acp/diffHunksModel';
import { buildNumberedDiffRows, type NumberedDiffLineRow, type NumberedDiffRow } from '@cliora/lib/textDiff';
import { useMobileI18n } from '../../i18n/mobileI18n';
import type { DiffReviewScope } from '../../models/diffReviewHelper';
import { IconChevronDown, IconChevronUp } from '../Icons';
import { Button, PageHeader } from '../ui';
import { reviewStep } from './changesModel';
import { Note, NoteEditor } from './LineNotes';
import { NotesBar, Notice, State, UndoNotice, type ReviewNotes } from './parts';
import { useReasonText } from './text';
import { useFileDiff } from './useFileDiff';
import type { Rewind } from './useRewind';
import styles from './Changes.module.css';

const NO_ROWS: NumberedDiffRow[] = [];
const SIGNS = { insert: '+', delete: '−', equal: ' ' } as const;

type Line = Pick<AcpDiffComment, 'side' | 'line' | 'lineKind' | 'codeExcerpt'>;

function lineOf(row: NumberedDiffLineRow): Line | null {
  const side = row.kind === 'delete' ? 'old' : 'new';
  const line = side === 'old' ? row.oldLine : row.newLine ?? row.oldLine;
  if (!line) return null;
  const lineKind = row.kind === 'insert' ? 'add' : row.kind === 'delete' ? 'delete' : 'context';
  return { side, line, lineKind, codeExcerpt: row.text };
}

type DiffLineProps = {
  row: NumberedDiffLineRow;
  index: number;
  /** Belongs to the change the counter names. */
  here: boolean;
  /** The one line that Tab reaches; arrow keys move on from it. */
  tabStop: boolean;
  onOpen: (index: number) => void;
  onFocus: (index: number) => void;
};

const DiffLine = memo(function DiffLine({ row, index, here, tabStop, onOpen, onFocus }: DiffLineProps) {
  return (
    <div
      role="row"
      tabIndex={tabStop ? 0 : -1}
      className={`${styles.line} ${styles[row.kind]} ${here ? styles.here : ''}`}
      onClick={() => { if (!window.getSelection()?.toString()) onOpen(index); }}
      onFocus={() => onFocus(index)}
      data-row={index}
      data-testid={`changes-diff-row-${index}`}
    >
      <span role="rowheader" className={styles.number}>{lineOf(row)?.line}</span>
      <span role="gridcell" className={styles.sign}>{SIGNS[row.kind]}</span>
      <span role="gridcell" className={styles.code}>
        {row.pieces?.length
          ? row.pieces.map((piece, at) => (
            piece.op === 'equal' ? piece.text : <mark key={at} className={styles.word}>{piece.text}</mark>
          ))
          : row.text || ' '}
      </span>
    </div>
  );
});

type DiffPageProps = {
  sessionId: string;
  hostId?: string | null;
  path: string;
  title: string;
  /** "New · src/auth" */
  note: string;
  /** The files in the order of the list, for reading on without going back to it. */
  paths: readonly string[];
  /** Coming back from the next file starts at the last change. */
  startAt: 'first' | 'last';
  scope: DiffReviewScope;
  scopeSelect: ReactNode;
  onScope: (scope: DiffReviewScope) => void;
  wrap: boolean;
  directory: string | null;
  commentKey: string;
  comments: readonly AcpDiffComment[];
  refreshToken: number;
  notes: ReviewNotes;
  rewind: Rewind;
  notice: string | null;
  headerActions: ReactNode;
  onOpenFile: (path: string, at: 'first' | 'last') => void;
  onBack: () => void;
};

/** One file. Mounted anew for every file, so nothing of the previous one is left. */
export function DiffPage({
  sessionId, hostId, path, title, note, paths, startAt, scope, scopeSelect, onScope, wrap, directory, commentKey,
  comments, refreshToken, notes, rewind, notice, headerActions, onOpenFile, onBack,
}: DiffPageProps) {
  const { t } = useMobileI18n();
  const reasonText = useReasonText();
  const { file, error, retry } = useFileDiff({ sessionId, hostId, path, scope, commentKey, directory, refreshToken });
  const scroller = useRef<HTMLElement>(null);
  const [hunkIndex, setHunkIndex] = useState(0);
  const [focusRow, setFocusRow] = useState<number | null>(null);
  const [openLine, setOpenLine] = useState<Line | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const draft = useRef('');
  const positioned = useRef<DiffReviewScope | null>(null);
  const ownScroll = useRef(false);

  const diff = useMemo(
    () => (file?.texts ? buildNumberedDiffRows(file.texts.before, file.texts.after) : null),
    [file?.texts],
  );
  const rows = diff?.rows ?? NO_ROWS;
  const hunks = useMemo(() => extractDiffHunks(rows), [rows]);
  const current = Math.min(hunkIndex, Math.max(0, hunks.length - 1));
  const hunkOfRow = (index: number) => hunks.find((hunk) => index >= hunk.startRowIndex && index <= hunk.endRowIndex);

  const ownComments = useMemo(() => commentsForPath(comments, path, directory), [comments, path, directory]);
  const staleComments = ownComments.filter((item) => item.stale);
  const lineComments = useMemo(() => {
    const lines = new Map<string, AcpDiffComment[]>();
    for (const item of ownComments) {
      if (item.stale) continue;
      const key = `${item.side}:${item.line}`;
      lines.set(key, [...(lines.get(key) ?? []), item]);
    }
    return lines;
  }, [ownComments]);

  // The line may have moved while its note was being written: the nearest line with the same text is the one.
  const openRow = useMemo(() => {
    if (!openLine) return -1;
    let best = -1;
    let distance = Infinity;
    rows.forEach((row, index) => {
      if (row.kind === 'skip') return;
      const line = lineOf(row);
      if (!line || line.side !== openLine.side || line.codeExcerpt !== openLine.codeExcerpt) return;
      const away = Math.abs(line.line - openLine.line);
      if (away < distance) [best, distance] = [index, away];
    });
    return best;
  }, [openLine, rows]);

  const scrollToHunk = (index: number) => {
    setHunkIndex(index);
    const area = scroller.current;
    const row = area?.querySelector(`[data-row="${hunks[index]?.startRowIndex}"]`);
    if (!area || !row) return;
    const before = area.scrollTop;
    area.scrollTop += row.getBoundingClientRect().top - area.getBoundingClientRect().top - area.clientHeight / 4;
    // A browser announces only a real movement. That event must not choose another change.
    ownScroll.current = area.scrollTop !== before;
  };

  // A new file or scope starts at its first or last change. A refresh of the same one stays where it is.
  useLayoutEffect(() => {
    if (!file || positioned.current === scope) return;
    positioned.current = scope;
    if (!hunks.length) return;
    if (startAt === 'last') scrollToHunk(hunks.length - 1);
    else setHunkIndex(0);
  });

  const followScroll = () => {
    if (ownScroll.current) {
      ownScroll.current = false;
      return;
    }
    const area = scroller.current;
    if (!area || hunks.length < 2) return;
    if (area.scrollTop + area.clientHeight >= area.scrollHeight - 2) return setHunkIndex(hunks.length - 1);
    const reading = area.getBoundingClientRect().top + area.clientHeight / 3;
    const next = hunks.findIndex((hunk) => {
      const row = area.querySelector(`[data-row="${hunk.startRowIndex}"]`);
      return Boolean(row && row.getBoundingClientRect().top > reading);
    });
    setHunkIndex(next < 0 ? hunks.length - 1 : Math.max(0, next - 1));
  };

  const open = useStableCallback((index: number) => {
    const row = rows[index];
    const line = row && row.kind !== 'skip' ? lineOf(row) : null;
    // While a saved note is being changed, a tap beside it must not lose the text.
    if (!line || editingId) return;
    // A tap on another line moves an unfinished note there instead of dropping it.
    if (openRow === index && !draft.current.trim()) return closeEditor();
    setOpenLine(line);
  });
  const focusLine = useStableCallback((index: number) => setFocusRow(index));
  const closeEditor = () => {
    draft.current = '';
    setOpenLine(null);
    setEditingId(null);
  };
  const editNote = (id: string | null) => {
    draft.current = comments.find((item) => item.id === id)?.body ?? '';
    setOpenLine(null);
    setEditingId(id);
  };

  // The editor opens below its line, which may be the last one on the screen.
  useEffect(() => {
    if (openLine) scroller.current?.querySelector('[data-testid="changes-comment-editor"]')?.scrollIntoView({ block: 'nearest' });
  }, [openLine]);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    const index = Number(target.dataset.row ?? NaN);
    if (Number.isNaN(index)) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      return open(index);
    }
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    let next = index + step;
    while (rows[next]?.kind === 'skip') next += step;
    scroller.current?.querySelector<HTMLElement>(`[data-row="${next}"]`)?.focus();
  };

  const saveNote = (text: string) => {
    const row = rows[openRow];
    const line = row && row.kind !== 'skip' ? lineOf(row) : null;
    if (line && addDiffComment(commentKey, { scope, path, ...line, body: text })) closeEditor();
  };

  const go = (delta: -1 | 1) => {
    const step = reviewStep(delta, { index: current, count: hunks.length }, paths, path);
    if (step?.kind === 'hunk') scrollToHunk(step.index);
    else if (step) onOpenFile(step.path, step.at);
  };
  const previous = reviewStep(-1, { index: current, count: hunks.length }, paths, path);
  const next = reviewStep(1, { index: current, count: hunks.length }, paths, path);
  const fileIndex = paths.indexOf(path);

  const editor = openLine && (
    <div className={styles.inline} data-testid="changes-comment-editor">
      {openRow < 0 && <p className={styles.staleText}>{t('changes.commentStale')}</p>}
      <NoteEditor
        text={draft}
        label={t('changes.commentOnLine', { line: openLine.line })}
        inputTestId="changes-comment-input"
        saveTestId="changes-comment-save-btn"
        disabled={openRow < 0}
        revert={rewind.allowed && file && hunkOfRow(openRow) ? {
          onClick: () => rewind.openHunk(file, scope, rows, hunkOfRow(openRow)!),
          testId: `changes-revert-hunk-${hunkOfRow(openRow)!.index}`,
        } : undefined}
        onSave={saveNote}
        onCancel={closeEditor}
      />
    </div>
  );

  const renderBody = () => {
    if (!file) {
      return error
        ? <State title={t('changes.fileLoadFailed')} detail={error} action={<Button onClick={retry}>{t('common.retry')}</Button>} testId="changes-file-error" />
        : <State title={t('common.loading')} />;
    }
    if (scope === 'turn' && file.review && !file.review.available) {
      return (
        <State
          title={t('changes.scopeUnavailable')}
          detail={reasonText(file.review.reason)}
          action={<Button onClick={() => onScope('worktree')}>{t('changes.scopeWorktree')}</Button>}
          testId="changes-scope-unavailable"
        />
      );
    }
    if (file.worktree.isBinary) return <State title={t('changes.binary')} testId="changes-binary" />;
    if (!file.texts || diff?.tooLarge) return <State title={t('changes.tooLarge')} testId="changes-too-large" />;
    if (!rows.length) return <State title={t('changes.noTextChange')} testId="changes-no-text-change" />;
    const tabStop = focusRow !== null && rows[focusRow] && rows[focusRow].kind !== 'skip'
      ? focusRow
      : rows.findIndex((row) => row.kind !== 'skip');
    return (
      <>
        {file.worktree.truncated && <Notice testId="changes-truncated">{t('changes.truncated')}</Notice>}
        <div
          role="grid"
          aria-label={t('changes.diffLabel', { file: title })}
          className={`${styles.lines} ${wrap ? '' : styles.noWrap}`}
          onKeyDown={onKeyDown}
          data-testid="changes-lines"
        >
          {rows.map((row, index) => {
            if (row.kind === 'skip') {
              return <div key={index} className={styles.skip}>{t('changes.linesHidden', { count: row.count })}</div>;
            }
            const line = lineOf(row);
            const lineNotes = line && lineComments.get(`${line.side}:${line.line}`);
            const hunk = hunks[current];
            return [
              <DiffLine
                key={index}
                row={row}
                index={index}
                here={Boolean(hunk && index >= hunk.startRowIndex && index <= hunk.endRowIndex)}
                tabStop={index === tabStop}
                onOpen={open}
                onFocus={focusLine}
              />,
              lineNotes && (
                <div key={`${index}-notes`} className={styles.inline}>
                  {lineNotes.map((item) => (
                    <Note
                      key={item.id}
                      note={item}
                      commentKey={commentKey}
                      editing={editingId === item.id}
                      text={draft}
                      onEdit={editNote}
                    />
                  ))}
                </div>
              ),
              openRow === index && <div key="editor">{editor}</div>,
            ];
          })}
        </div>
      </>
    );
  };

  return (
    <section className={styles.diffPage} data-testid="changes-diff-view">
      <PageHeader title={title} onBack={onBack} backTestId="changes-diff-back-btn" actions={headerActions} />
      <main
        ref={scroller}
        className={styles.diffBody}
        onScroll={followScroll}
        data-swipe-back-ignore={wrap ? undefined : 'true'}
      >
        <div className={styles.diffTop}>
          <div className={styles.scopeRow}>
            <span className={`${styles.path} ${styles.muted}`} data-testid="changes-file-path">{note}</span>
            {scopeSelect}
          </div>
          <UndoNotice rewind={rewind} />
          {notice && <Notice>{notice}</Notice>}
          {file && error && (
            <Notice tone="danger" action={<Button onClick={retry}>{t('common.retry')}</Button>}>{error}</Notice>
          )}
          {staleComments.length > 0 && (
            <div data-testid="changes-stale-comments-banner">
              <p className={styles.staleText}>{t('changes.commentStale')}</p>
              {staleComments.map((item) => (
                <Note key={item.id} note={item} commentKey={commentKey} editing={false} text={draft} onEdit={editNote} />
              ))}
            </div>
          )}
          {openRow < 0 && editor}
        </div>
        {renderBody()}
      </main>

      {!openLine && !editingId && (
        <footer className={styles.diffFooter}>
          <NotesBar notes={notes} testId="changes-diff-add-draft-btn" />
          <nav className={styles.steps} aria-label={t('changes.stepsLabel')} data-testid="changes-hunk-nav">
            <button type="button" className={styles.step} disabled={!previous} onClick={() => go(-1)} data-testid="changes-prev-hunk-btn">
              <IconChevronUp size={18} />
              {previous?.kind === 'file' ? t('changes.prevFile') : t('changes.prevHunk')}
            </button>
            <span className={styles.position} role="status">
              {hunks.length > 0 && (
                <span data-testid="changes-hunk-counter">
                  {t('changes.hunkIndex', { current: current + 1, total: hunks.length })}
                </span>
              )}
              {fileIndex >= 0 && paths.length > 1 && (
                <span data-testid="changes-file-counter">
                  {t('changes.fileIndex', { current: fileIndex + 1, total: paths.length })}
                </span>
              )}
            </span>
            <button type="button" className={styles.step} disabled={!next} onClick={() => go(1)} data-testid="changes-next-hunk-btn">
              {next?.kind === 'file' ? t('changes.nextFile') : t('changes.nextHunk')}
              <IconChevronDown size={18} />
            </button>
          </nav>
        </footer>
      )}
    </section>
  );
}

/** Keeps one identity for the memoized lines and always runs the latest version. */
function useStableCallback<A extends unknown[]>(callback: (...args: A) => void) {
  const latest = useRef(callback);
  latest.current = callback;
  return useRef((...args: A) => latest.current(...args)).current;
}
