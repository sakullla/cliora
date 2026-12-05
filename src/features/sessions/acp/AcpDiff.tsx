import { type ReactNode, useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { diffLineArrays, diffRows, splitLines, trimCommonLines, type DiffOp, type DiffPiece } from '../../../lib/textDiff';
import { AcpCopyButton } from './AcpCopyButton';
import { splitMatchRuns } from './acpSearch';
import { displayPath, insideDirectory, visibleControls } from './acpView';
import styles from './acp.module.css';
import inspectorStyles from './AcpInspector.module.css';

/** Line budget for an exact Myers diff on the changed core; beyond it only counts + Twiglane fallback are shown. */
const DIFF_LINE_LIMIT = 4000;
/** Rows drawn per increment; remaining rows can be expanded on demand. */
const ROW_LIMIT = 400;
/** Context lines retained around the trimmed changed region. */
const DIFF_CONTEXT = 2;

type NumberedDiffRow =
  | { kind: 'skip'; count: number }
  | { kind: DiffOp; text: string; pieces?: DiffPiece[]; oldLine: number | null; newLine: number | null };

type Computed = { rows: NumberedDiffRow[]; added: number; removed: number; tooLarge: boolean };

function estimateMultisetCounts(before: readonly string[], after: readonly string[]): { added: number; removed: number } {
  const remaining = new Map<string, number>();
  for (const line of before) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  let matched = 0;
  for (const line of after) {
    const count = remaining.get(line) ?? 0;
    if (count > 0) {
      remaining.set(line, count - 1);
      matched += 1;
    }
  }
  return {
    added: Math.max(0, after.length - matched),
    removed: Math.max(0, before.length - matched),
  };
}

function compute(oldText: string | null, newText: string): Computed {
  const after = splitLines(newText);
  if (oldText == null) {
    // A new file is all additions: no edit script is needed.
    const rows: NumberedDiffRow[] = after.map((text, index) => ({
      kind: 'insert',
      text,
      oldLine: null,
      newLine: index + 1,
    }));
    return { rows, added: after.length, removed: 0, tooLarge: false };
  }
  const before = splitLines(oldText);
  const trimmed = trimCommonLines(before, after, DIFF_CONTEXT);
  if (trimmed.same) {
    return { rows: [], added: 0, removed: 0, tooLarge: false };
  }
  if (trimmed.beforeSlice.length + trimmed.afterSlice.length > DIFF_LINE_LIMIT) {
    const stats = estimateMultisetCounts(trimmed.beforeSlice, trimmed.afterSlice);
    return { rows: [], added: stats.added, removed: stats.removed, tooLarge: true };
  }
  const lines = diffLineArrays(trimmed.beforeSlice, trimmed.afterSlice);
  const rawRows = diffRows(lines);
  let oldNo = trimmed.leadingSkipped + 1;
  let newNo = trimmed.leadingSkipped + 1;
  const rows: NumberedDiffRow[] = [];
  if (trimmed.leadingSkipped > 0) {
    rows.push({ kind: 'skip', count: trimmed.leadingSkipped });
  }
  for (const row of rawRows) {
    if (row.kind === 'skip') {
      oldNo += row.count;
      newNo += row.count;
      const previous = rows[rows.length - 1];
      if (previous?.kind === 'skip') previous.count += row.count;
      else rows.push({ kind: 'skip', count: row.count });
      continue;
    }
    if (row.kind === 'delete') {
      const current = oldNo;
      oldNo += 1;
      rows.push({ ...row, oldLine: current, newLine: null });
      continue;
    }
    if (row.kind === 'insert') {
      const current = newNo;
      newNo += 1;
      rows.push({ ...row, oldLine: null, newLine: current });
      continue;
    }
    const oldCurrent = oldNo;
    const newCurrent = newNo;
    oldNo += 1;
    newNo += 1;
    rows.push({ ...row, oldLine: oldCurrent, newLine: newCurrent });
  }
  if (trimmed.trailingSkipped > 0) {
    const previous = rows[rows.length - 1];
    if (previous?.kind === 'skip') previous.count += trimmed.trailingSkipped;
    else rows.push({ kind: 'skip', count: trimmed.trailingSkipped });
  }
  return {
    rows,
    added: lines.filter((line) => line.op === 'insert').length,
    removed: lines.filter((line) => line.op === 'delete').length,
    tooLarge: false,
  };
}

function renderHighlighted(text: string, query: string, caseSensitive: boolean) {
  const safe = visibleControls(text);
  if (!query.trim()) return safe || ' ';
  const runs = splitMatchRuns(safe, query, caseSensitive);
  if (!runs.length) return ' ';
  return runs.map((run, index) => run.hit
    ? <mark key={index} className={styles.findMark}>{run.text}</mark>
    : run.text);
}

function renderRowContent(row: Extract<NumberedDiffRow, { text: string }>, query: string, caseSensitive: boolean) {
  if (query.trim()) return renderHighlighted(row.text, query, caseSensitive);
  if (!row.pieces?.length) return visibleControls(row.text) || ' ';
  return row.pieces.map((piece, index) => {
    const text = visibleControls(piece.text);
    if (piece.op === 'insert') return <span key={index} className={styles.diffWordIns}>{text}</span>;
    if (piece.op === 'delete') return <span key={index} className={styles.diffWordDel}>{text}</span>;
    return text;
  });
}

/**
 * A file change: its path (clickable when inside the session directory), added
 * and removed line counts, copy-updated-text action, line-number gutters, and
 * incremental row expansion for long diffs.
 */
export function AcpDiff({
  path,
  oldText,
  newText,
  truncated,
  previousOmitted = false,
  label,
  badge,
  open = true,
  embedded = false,
  embeddedActions,
  forceOpen = false,
  directory,
  onOpenPath,
  onOpenTwiglane,
  twiglaneBusy = false,
  searchQuery = '',
  searchCase = false,
}: {
  path: string;
  oldText: string | null;
  newText: string;
  truncated: boolean;
  previousOmitted?: boolean;
  /** The heading; defaults to "new" or "edit" with the path. */
  label?: string;
  /** A small badge in the heading, e.g. the decision behind a write the host made. */
  badge?: ReactNode;
  open?: boolean;
  /** Slimmer embedded presentation inside AcpDiffDrawer where the drawer header already shows the filename and actions. */
  embedded?: boolean;
  /** Optional inline actions placed in the slim embedded header (e.g. locate step). */
  embeddedActions?: ReactNode;
  /** Forces the diff open when search or navigation lands inside it. */
  forceOpen?: boolean;
  /** Session working directory; enables direct file opening when `path` lies inside. */
  directory?: string;
  onOpenPath?: (target: string) => Promise<void>;
  /** Launches Twiglane review for the full worktree when inline diff is degraded or user wants full review. */
  onOpenTwiglane?: () => void;
  twiglaneBusy?: boolean;
  searchQuery?: string;
  searchCase?: boolean;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  const [expanded, setExpanded] = useState(open || forceOpen);
  const [prevForceOpen, setPrevForceOpen] = useState(forceOpen);
  if (forceOpen !== prevForceOpen) {
    setPrevForceOpen(forceOpen);
    if (forceOpen) setExpanded(true);
  }
  const [rowLimit, setRowLimit] = useState(ROW_LIMIT);
  const [wrap, setWrap] = useState(true);
  const [openError, setOpenError] = useState('');
  // Compute line diffs lazily when expanded so a batch tool call with dozens of folded diffs
  // spends zero CPU and memory until the reader opens one.
  const diff = useMemo(() => (expanded ? compute(oldText, newText) : null), [expanded, oldText, newText]);

  useEffect(() => {
    setRowLimit(ROW_LIMIT);
  }, [path, oldText, newText]);

  const minLimitForSearch = useMemo(() => {
    const trimmed = searchQuery.trim();
    if (!diff || !forceOpen || !trimmed || diff.rows.length <= ROW_LIMIT) return ROW_LIMIT;
    const needle = searchCase ? trimmed : trimmed.toLowerCase();
    let lastHit = -1;
    for (let index = diff.rows.length - 1; index >= 0; index -= 1) {
      const row = diff.rows[index];
      if (row.kind === 'skip') continue;
      const hay = visibleControls(row.text);
      if ((searchCase ? hay : hay.toLowerCase()).includes(needle)) {
        lastHit = index;
        break;
      }
    }
    return lastHit >= ROW_LIMIT ? Math.ceil((lastHit + 1) / ROW_LIMIT) * ROW_LIMIT : ROW_LIMIT;
  }, [forceOpen, searchQuery, searchCase, diff]);

  const effectiveLimit = Math.max(rowLimit, minLimitForSearch);
  const shown = diff ? diff.rows.slice(0, effectiveLimit) : [];
  const hidden = diff ? diff.rows.length - shown.length : 0;
  const heading = label ?? (oldText == null ? t('sessions.acpDiffNew', { path }) : t('sessions.acpDiffEdit', { path }));
  const canOpenPath = !!onOpenPath && !!directory && insideDirectory(directory, path);
  // The heading reads in words with only the path in mono; a path inside the session
  // directory is shown relative to it (the hover text keeps it whole). While finding,
  // the whole path stays so every hit the count includes is visible.
  const pathAt = heading.lastIndexOf(path);
  const shownPath = searchQuery.trim() ? path : displayPath(directory, path);
  const headingSuffix = pathAt < 0 ? '' : heading.slice(pathAt + path.length);
  const headingView = !path || pathAt < 0
    ? renderHighlighted(heading, searchQuery, searchCase)
    : <>
      {pathAt > 0 && renderHighlighted(heading.slice(0, pathAt), searchQuery, searchCase)}
      <span className={styles.diffPathName}>{renderHighlighted(shownPath, searchQuery, searchCase)}</span>
      {headingSuffix && renderHighlighted(headingSuffix, searchQuery, searchCase)}
    </>;

  const canWrapToggle = expanded && !!diff && !diff.tooLarge && diff.rows.length > 0;
  const wrapButton = canWrapToggle ? <button
    type="button"
    className={styles.codeToggle}
    data-diff-wrap=""
    aria-pressed={wrap}
    title={t(wrap ? 'sessions.acpDiffNoWrap' : 'sessions.acpDiffWrap')}
    onClick={() => setWrap((current) => !current)}
  >
    {t(wrap ? 'sessions.acpDiffWrap' : 'sessions.acpDiffNoWrap')}
  </button> : null;

  return <div className={`${styles.diff} ${inspectorStyles.diffCardRefined}`} data-content="diff" data-open={expanded || undefined} data-embedded={embedded || undefined}>
    {embedded
      ? <div className={`${styles.diffHeadEmbedded} ${inspectorStyles.diffCardHeadRefined}`}>
        <span className={styles.diffPath} title={label || path}>
          <span className={label ? styles.diffPieceTitle : styles.diffPathName}>{label ?? shownPath}</span>
        </span>
        <span className={styles.diffHeadTools}>
          {diff && (diff.added > 0 || diff.removed > 0) && <span className={styles.diffStats}>
            {diff.added > 0 && <span className={styles.diffAdded}>{t('sessions.acpDiffAdded', { count: diff.added })}</span>}
            {diff.removed > 0 && <span className={styles.diffRemoved}>{t('sessions.acpDiffRemoved', { count: diff.removed })}</span>}
          </span>}
          {wrapButton}
          {embeddedActions}
          <AcpCopyButton text={newText} label={t('sessions.acpDiffCopyNew')} />
        </span>
      </div>
      : <div className={`${styles.diffHead} ${inspectorStyles.diffCardHeadRefined}`}>
        <button
          type="button"
          className={styles.diffToggle}
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => setExpanded((value) => !value)}
        >
          <Icon name="chevronRight" size={12} className={styles.disclosure} />
          <Icon name="file" size={12} className={styles.diffGlyph} />
          <span className={styles.diffPath} title={path}>
            {headingView}
          </span>
        </button>
        <span className={styles.diffHeadTools}>
          {badge}
          {diff && (diff.added > 0 || diff.removed > 0) && <span className={styles.diffStats}>
            {diff.added > 0 && <span className={styles.diffAdded}>{t('sessions.acpDiffAdded', { count: diff.added })}</span>}
            {diff.removed > 0 && <span className={styles.diffRemoved}>{t('sessions.acpDiffRemoved', { count: diff.removed })}</span>}
          </span>}
          {wrapButton}
          {canOpenPath && <button
            type="button"
            className={styles.iconAction}
            data-diff-open=""
            aria-label={t('sessions.acpLocationOpen', { path })}
            title={t('sessions.acpLocationOpen', { path })}
            onClick={() => {
              setOpenError('');
              void onOpenPath(path).catch((value) => setOpenError(String((value as { message?: string })?.message ?? value)));
            }}
          >
            <Icon name="arrowUpRight" size={12} />
          </button>}
          <AcpCopyButton text={newText} label={t('sessions.acpDiffCopyNew')} />
        </span>
      </div>}
    {expanded && diff && <div id={bodyId} className={styles.diffBody}>
      {openError && <p className={styles.error} role="alert">{openError}</p>}
      {previousOmitted && <p className={styles.note}>{t('sessions.acpDiffPreviousOmitted')}</p>}
      {diff.tooLarge
        ? <div className={styles.diffFallbackBanner} data-acp-diff-too-large="">
          <p className={styles.note}>{t('sessions.acpDiffTooLarge')}</p>
          {onOpenTwiglane && <button
            type="button"
            className={styles.diffTwiglaneBtn}
            data-acp-diff-open-twiglane=""
            disabled={twiglaneBusy}
            onClick={onOpenTwiglane}
          >
            <Icon name="branch" size={12} />
            <span>{twiglaneBusy ? t('sessions.acpDiffDrawerTwiglaneOpening') : t('sessions.acpDiffOpenTwiglaneFull')}</span>
          </button>}
        </div>
        : diff.rows.length === 0
          ? <div className={styles.diffFallbackBanner}>
            <p className={styles.note}>{t('sessions.acpDiffNoLineChanges')}</p>
            {truncated && onOpenTwiglane && <button
              type="button"
              className={styles.diffTwiglaneBtn}
              data-acp-diff-open-twiglane=""
              disabled={twiglaneBusy}
              onClick={onOpenTwiglane}
            >
              <Icon name="branch" size={12} />
              <span>{twiglaneBusy ? t('sessions.acpDiffDrawerTwiglaneOpening') : t('sessions.acpDiffOpenTwiglaneFull')}</span>
            </button>}
          </div>
          : <div className={`${styles.diffRows} ${inspectorStyles.diffRowsRefined}`} data-nowrap={!wrap || undefined} role="table" aria-label={heading}>
            {shown.map((row, index) => row.kind === 'skip'
              ? <div key={index} className={`${styles.diffSkip} ${inspectorStyles.diffSkipRefined}`} role="row">
                <span role="cell">{t('sessions.acpDiffSkip', { count: row.count })}</span>
              </div>
              : <div key={index} className={`${styles.diffRow} ${inspectorStyles.diffRowRefined}`} data-op={row.kind} role="row">
                <span className={`${styles.diffLineNo} ${inspectorStyles.diffLineNoRefined}`} role="cell" aria-label={t('sessions.acpDiffOldLine')}>{row.oldLine ?? ''}</span>
                <span className={`${styles.diffLineNo} ${inspectorStyles.diffLineNoRefined}`} role="cell" aria-label={t('sessions.acpDiffNewLine')}>{row.newLine ?? ''}</span>
                <span className={styles.diffSign} role="cell" aria-label={t(row.kind === 'insert' ? 'sessions.acpDiffInsertLine' : row.kind === 'delete' ? 'sessions.acpDiffDeleteLine' : 'sessions.acpDiffSameLine')}>
                  {row.kind === 'insert' ? '+' : row.kind === 'delete' ? '−' : ' '}
                </span>
                <span className={styles.diffText} role="cell">{renderRowContent(row, searchQuery, searchCase)}</span>
              </div>)}
            {hidden > 0 && <div className={styles.diffMoreBar}>
              <span className={styles.note}>{t('sessions.acpDiffMoreRows', { count: hidden })}</span>
              <button
                type="button"
                className={styles.linkAction}
                data-diff-more=""
                onClick={() => setRowLimit((current) => Math.max(current, effectiveLimit) + ROW_LIMIT)}
              >
                {t('sessions.acpDiffShowMore', { count: hidden })}
              </button>
            </div>}
          </div>}
      {truncated && <div className={styles.diffTruncatedBar}>
        <p className={styles.truncatedNote}>{t('sessions.acpDiffTruncated')}</p>
        {!diff.tooLarge && diff.rows.length > 0 && onOpenTwiglane && <button
          type="button"
          className={styles.diffTwiglaneBtn}
          data-acp-diff-open-twiglane=""
          disabled={twiglaneBusy}
          onClick={onOpenTwiglane}
        >
          <Icon name="branch" size={12} />
          <span>{twiglaneBusy ? t('sessions.acpDiffDrawerTwiglaneOpening') : t('sessions.acpDiffOpenTwiglaneFull')}</span>
        </button>}
      </div>}
    </div>}
  </div>;
}
