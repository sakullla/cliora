import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { MatchedText } from '@cliora/components/MatchedText';
import {
  ACP_DIFF_COMMENTS_MAX,
  addDiffComment,
  commentsForPath,
  type AcpDiffComment,
} from '@cliora/features/sessions/acp/diffCommentsModel';
import { extractDiffHunks } from '@cliora/features/sessions/acp/diffHunksModel';
import { buildNumberedDiffRows, type NumberedDiffLineRow, type NumberedDiffRow } from '@cliora/lib/textDiff';
import { useMobileI18n } from '../../i18n/mobileI18n';
import {
  highlightLinesAsync,
  inferLanguageFromPath,
  overlayDiffPieces,
  runsText,
  type HighlightRun,
} from '../../lib/codeHighlight';
import type { DiffReviewScope } from '../../models/diffReviewHelper';
import { IconChevronDown, IconChevronUp, IconSearch } from '../Icons';
import { Button, IconButton, PageHeader } from '../ui';
import { SearchBar } from '../ui/SearchBar';
import { reviewStep } from './changesModel';
import { Note, NoteEditor } from './LineNotes';
import { NotesBar, Notice, State, UndoNotice, type ReviewNotes } from './parts';
import { useReasonText } from './text';
import { useFileDiff } from './useFileDiff';
import { useDiffFind } from './useDiffFind';
import { useNoteDraft, type Line } from './useNoteDraft';
import type { Rewind } from './useRewind';
import styles from './Changes.module.css';

const NO_ROWS: NumberedDiffRow[] = [];
const SIGNS = { insert: '+', delete: '−', equal: ' ' } as const;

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
  /** Optional syntax highlight runs matching `row.text`. */
  runs: readonly HighlightRun[] | null;
  /** Belongs to the change the counter names. */
  here: boolean;
  term: string;
  activeHit: boolean;
  /** The one line that Tab reaches; arrow keys move on from it. */
  tabStop: boolean;
  onOpen: (index: number) => void;
  onFocus: (index: number) => void;
};

const DiffLine = memo(function DiffLine({ row, index, runs, here, term, activeHit, tabStop, onOpen, onFocus }: DiffLineProps) {
  const content = term
    ? <MatchedText text={row.text} query={term} className={styles.match} literal />
    : row.pieces?.length
      ? overlayDiffPieces(row.pieces, runs).map((seg, at) => {
        const inner = seg.className ? <span className={seg.className}>{seg.text}</span> : seg.text;
        return seg.changed
          ? <mark key={at} className={styles.word}>{inner}</mark>
          : <Fragment key={at}>{inner}</Fragment>;
      })
      : runs && runs.length > 0
        ? runs.map((run, at) => (
          run.className
            ? <span key={at} className={run.className}>{run.text}</span>
            : <Fragment key={at}>{run.text}</Fragment>
        ))
        : row.text || ' ';

  return (
    <div
      role="row"
      tabIndex={tabStop ? 0 : -1}
      className={`${styles.line} ${styles[row.kind]} ${here ? styles.here : ''}`}
      onClick={() => { if (!window.getSelection()?.toString()) onOpen(index); }}
      onFocus={() => onFocus(index)}
      data-row={index}
      data-current-match={activeHit || undefined}
      data-testid={`changes-diff-row-${index}`}
    >
      <span role="rowheader" className={styles.number}>{lineOf(row)?.line}</span>
      <span role="gridcell" className={styles.sign}>{SIGNS[row.kind]}</span>
      <span role="gridcell" className={styles.code}>{content}</span>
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
  const draft = useNoteDraft(commentKey, path);
  const openLine = draft.target && 'line' in draft.target ? draft.target.line : null;
  const editingId = draft.target && 'id' in draft.target ? draft.target.id : null;
  /** Counts the taps that would have replaced an unsaved text. Zero: nothing to explain. */
  const [held, setHeld] = useState(0);
  const positioned = useRef<DiffReviewScope | null>(null);
  const ownScroll = useRef(false);

  const diff = useMemo(
    () => (file?.texts ? buildNumberedDiffRows(file.texts.before, file.texts.after) : null),
    [file?.texts],
  );
  const language = useMemo(() => inferLanguageFromPath(path), [path]);
  const [syntaxLines, setSyntaxLines] = useState<{
    before: string | null;
    after: string;
    oldLines: HighlightRun[][] | null;
    newLines: HighlightRun[][] | null;
  } | null>(null);

  useEffect(() => {
    if (!file?.texts || !language || diff?.tooLarge || file.worktree.isBinary) {
      setSyntaxLines(null);
      return;
    }
    const { before, after } = file.texts;
    let cancelled = false;
    void Promise.all([
      before ? highlightLinesAsync(before, language) : Promise.resolve(null),
      after ? highlightLinesAsync(after, language) : Promise.resolve(null),
    ]).then(([oldLines, newLines]) => {
      if (!cancelled) setSyntaxLines({ before, after, oldLines, newLines });
    });
    return () => {
      cancelled = true;
    };
  }, [file?.texts, file?.worktree.isBinary, diff?.tooLarge, language]);

  const activeSyntax =
    syntaxLines && file?.texts && syntaxLines.before === file.texts.before && syntaxLines.after === file.texts.after
      ? syntaxLines
      : null;

  const runsForRow = (row: NumberedDiffLineRow): readonly HighlightRun[] | null => {
    if (!activeSyntax) return null;
    const candidate = row.kind === 'delete'
      ? (row.oldLine != null ? activeSyntax.oldLines?.[row.oldLine - 1] : null)
      : (row.newLine != null ? activeSyntax.newLines?.[row.newLine - 1] : null)
        ?? (row.oldLine != null ? activeSyntax.oldLines?.[row.oldLine - 1] : null);
    if (!candidate) return null;
    return runsText(candidate) === row.text ? candidate : null;
  };
  // Without readable content there is no line to hang a note on, and its editor moves above the content.
  const readable = Boolean(file?.texts) && !diff?.tooLarge && !file?.worktree.isBinary
    && !(scope === 'turn' && file?.review && !file.review.available);
  const rows = readable && diff ? diff.rows : NO_ROWS;
  const find = useDiffFind(rows, scroller);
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

  const editing = editingId ? ownComments.find((item) => item.id === editingId) : undefined;
  // The note under the editor lost its line, or the line is folded away now.
  const editingAway = Boolean(editing && (editing.stale || !rows.some((row) => {
    const line = row.kind === 'skip' ? null : lineOf(row);
    return line?.side === editing.side && line.line === editing.line;
  })));
  const writing = Boolean(openLine || editing);
  const editorAway = openLine ? openRow < 0 : editingAway;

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
    if (!line) return;
    if (find.open) find.close();
    if (openLine) {
      if (openRow === index && !draft.text.current.trim()) return closeEditor();
      // A tap on another line moves an unfinished note there instead of dropping it.
      return draft.move({ line });
    }
    // While a saved note is being changed, a tap beside it must not lose the text.
    if (editing && draft.isDirty()) return setHeld((count) => count + 1);
    draft.start({ line });
  });
  const focusLine = useStableCallback((index: number) => setFocusRow(index));
  const closeEditor = () => {
    setHeld(0);
    draft.close();
  };
  const editNote = (id: string | null) => {
    if (!id) return closeEditor();
    if (writing && draft.isDirty()) return setHeld((count) => count + 1);
    setHeld(0);
    draft.start({ id }, comments.find((item) => item.id === id)?.body);
  };
  const writeNote = (text: string) => {
    setHeld(0);
    draft.write(text);
  };

  // The editor opens below its line, which may be the last one on the screen, and moves above the content when
  // the line disappears. A held tap brings it back into view as well.
  const loaded = Boolean(file);
  useEffect(() => {
    if (draft.target && !find.open) scroller.current?.querySelector('[data-note-editor]')?.scrollIntoView({ block: 'nearest' });
  }, [draft.target, editorAway, loaded, held, find.open]);

  // The keyboard takes half of the page away, after the editor was brought into view.
  useEffect(() => {
    const area = scroller.current;
    if (!area || !writing) return;
    const observer = new ResizeObserver(() => {
      const editor = area.querySelector('[data-note-editor]');
      if (editor?.contains(document.activeElement)) editor.scrollIntoView({ block: 'nearest' });
    });
    observer.observe(area);
    return () => observer.disconnect();
  }, [writing]);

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

  // A file whose last change was reverted leaves the list. Its place there still leads on to its neighbours.
  const listed = useRef(paths);
  if (paths.includes(path)) listed.current = paths;
  const around = listed.current === paths ? paths
    : listed.current.filter((item) => item === path || paths.includes(item));

  const go = (delta: -1 | 1) => {
    const step = reviewStep(delta, { index: current, count: hunks.length }, around, path);
    if (step?.kind === 'hunk') scrollToHunk(step.index);
    else if (step) onOpenFile(step.path, step.at);
  };
  const previous = reviewStep(-1, { index: current, count: hunks.length }, around, path);
  const next = reviewStep(1, { index: current, count: hunks.length }, around, path);
  const fileIndex = paths.indexOf(path);

  const full = comments.length >= ACP_DIFF_COMMENTS_MAX;
  const heldHint = held > 0 ? t('changes.noteHeld') : null;
  const noteProps = { commentKey, text: draft.text, hint: heldHint, onChange: writeNote, onEdit: editNote };

  const editor = openLine && (
    <div className={styles.inline} data-testid="changes-comment-editor">
      <NoteEditor
        text={draft.text}
        onChange={writeNote}
        hint={file && openRow < 0 ? t('changes.noteLineGone')
          : full ? t('changes.notesFull', { count: ACP_DIFF_COMMENTS_MAX }) : heldHint}
        label={t('changes.commentOnLine', { line: openLine.line })}
        inputTestId="changes-comment-input"
        saveTestId="changes-comment-save-btn"
        disabled={openRow < 0 || full}
        revert={rewind.allowed && file && hunkOfRow(openRow) ? {
          onClick: () => rewind.openHunk(file, scope, rows, hunkOfRow(openRow)!, () => {
            // Its line is gone with the change. A text that was typed stays.
            if (!draft.text.current.trim()) closeEditor();
          }),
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
    const tabStop = find.index ?? (focusRow !== null && rows[focusRow] && rows[focusRow].kind !== 'skip'
      ? focusRow
      : rows.findIndex((row) => row.kind !== 'skip'));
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
                runs={runsForRow(row)}
                term={find.matched.has(index) ? find.term : ''}
                activeHit={find.index === index}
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
                      editing={editingId === item.id}
                      {...noteProps}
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
      {find.open ? <SearchBar target="diff" {...find.bar} /> : (
        <PageHeader title={title} onBack={onBack} backTestId="changes-diff-back-btn" actions={(
          <>
            {rows.length > 0 && (
              <IconButton label={t('changes.find')} onClick={find.show} testId="changes-find">
                <IconSearch size={20} />
              </IconButton>
            )}
            {headerActions}
          </>
        )} />
      )}
      <main
        ref={scroller}
        className={styles.diffBody}
        data-toast-room
        onScroll={followScroll}
        data-swipe-back-ignore={wrap ? undefined : 'true'}
      >
        <div className={styles.diffTop}>
          <div className={styles.scopeRow}>
            <span className={`${styles.path} ${styles.muted}`} data-testid="changes-file-path">{note}</span>
            {scopeSelect}
          </div>
          {notice && <Notice>{notice}</Notice>}
          {file && error && (
            <Notice tone="danger" action={<Button onClick={retry}>{t('common.retry')}</Button>}>{error}</Notice>
          )}
          {staleComments.length > 0 && (
            <div data-testid="changes-stale-comments-banner">
              <p className={styles.staleText}>{t('changes.commentStale')}</p>
              {staleComments.map((item) => (
                <Note key={item.id} note={item} editing={editingId === item.id} {...noteProps} />
              ))}
            </div>
          )}
          {openRow < 0 && editor}
          {editing && editingAway && !editing.stale && <Note note={editing} editing {...noteProps} />}
        </div>
        {renderBody()}
      </main>

      {!find.open && (
        <footer className={styles.diffFooter}>
          {!writing && <>
            <UndoNotice rewind={rewind} path={path} />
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
          </>}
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
