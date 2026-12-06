import { type ReactNode, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { writeClipboard } from '../../../lib/clipboard';
import {
  buildNumberedDiffRows,
  expandNumberedSkipRow,
  formatUnifiedPatch,
  type DiffPiece,
  type NumberedDiffLineRow,
  type NumberedDiffSkipRow,
} from '../../../lib/textDiff';
import { AcpCopyButton } from './AcpCopyButton';
import type { HighlightRun } from './acpHighlight';
import { AcpSessionContext } from './acpImageCache';
import { readHighlight, writeHighlight } from './acpRenderCache';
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
/** Context lines revealed per click on a skipped unchanged block. */
const SKIP_EXPAND_STEP = 20;
/** Syntax highlighting safety bounds for Diff views (R8, ADR-6). */
const DIFF_HIGHLIGHT_MAX_ROWS = 800;
const DIFF_HIGHLIGHT_MAX_SIDE_CHARS = 24_000;

type DisplayRow =
  | (NumberedDiffSkipRow & { skipKey: string })
  | NumberedDiffLineRow;

const HIGHLIGHTABLE_EXTS = new Set([
  'js', 'jsx', 'mjs', 'cjs', 'javascript',
  'ts', 'tsx', 'mts', 'cts', 'typescript',
  'json', 'jsonc', 'json5',
  'rs', 'rust',
  'py', 'python', 'python3',
  'sh', 'bash', 'zsh', 'shell',
  'toml',
  'yml', 'yaml',
  'go', 'golang',
  'css',
  'html', 'htm', 'xml', 'svg', 'vue',
  'sql',
]);

function languageFromPath(path: string): string | null {
  const base = path.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  return HIGHLIGHTABLE_EXTS.has(ext) ? ext : null;
}

function splitHighlightLines(runs: HighlightRun[]): HighlightRun[][] {
  const lines: HighlightRun[][] = [[]];
  for (const run of runs) {
    const parts = run.text.split('\n');
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) lines.push([]);
      if (parts[i]) lines[lines.length - 1].push({ text: parts[i], className: run.className });
    }
  }
  return lines;
}

function renderSyntaxRuns(runs: HighlightRun[] | undefined, fallbackText: string): ReactNode {
  if (!runs || !runs.length) return visibleControls(fallbackText) || ' ';
  return runs.map((run, index) => {
    const text = visibleControls(run.text);
    return run.className ? <span key={index} className={run.className}>{text}</span> : text;
  });
}

function mergePiecesWithSyntax(pieces: readonly DiffPiece[], runs: readonly HighlightRun[]): ReactNode {
  const out: ReactNode[] = [];
  let pIdx = 0;
  let pOff = 0;
  let rIdx = 0;
  let rOff = 0;
  let key = 0;

  while (pIdx < pieces.length) {
    const piece = pieces[pIdx];
    const pRemain = piece.text.length - pOff;
    if (pRemain <= 0) {
      pIdx += 1;
      pOff = 0;
      continue;
    }
    const run = rIdx < runs.length ? runs[rIdx] : null;
    const rRemain = run ? run.text.length - rOff : pRemain;
    if (run && rRemain <= 0) {
      rIdx += 1;
      rOff = 0;
      continue;
    }
    const take = Math.min(pRemain, rRemain);
    const slice = visibleControls(piece.text.slice(pOff, pOff + take));
    const tokenClass = run?.className ?? '';
    const opClass = piece.op === 'insert'
      ? styles.diffWordIns
      : piece.op === 'delete'
        ? styles.diffWordDel
        : '';
    const combined = [opClass, tokenClass].filter(Boolean).join(' ');
    out.push(combined ? <span key={key++} className={combined}>{slice}</span> : slice);
    pOff += take;
    if (run) rOff += take;
  }

  return out.length ? out : ' ';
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

function renderRowContent(
  row: NumberedDiffLineRow,
  query: string,
  caseSensitive: boolean,
  syntaxRuns?: HighlightRun[],
) {
  if (query.trim()) return renderHighlighted(row.text, query, caseSensitive);
  if (row.pieces?.length) {
    if (syntaxRuns?.length) return mergePiecesWithSyntax(row.pieces, syntaxRuns);
    return row.pieces.map((piece, index) => {
      const text = visibleControls(piece.text);
      if (piece.op === 'insert') return <span key={index} className={styles.diffWordIns}>{text}</span>;
      if (piece.op === 'delete') return <span key={index} className={styles.diffWordDel}>{text}</span>;
      return text;
    });
  }
  if (syntaxRuns?.length) return renderSyntaxRuns(syntaxRuns, row.text);
  return visibleControls(row.text) || ' ';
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
  partial = false,
  oldPath = null,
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
  /** Partial patch snippet without full surrounding file context (disables skip expansion). */
  partial?: boolean;
  /** Previous path when renamed or copied, used for unified patch headers. */
  oldPath?: string | null;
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
  const sessionId = useContext(AcpSessionContext);
  const bodyId = useId();
  const [expanded, setExpanded] = useState(open || forceOpen);
  const [prevForceOpen, setPrevForceOpen] = useState(forceOpen);
  if (forceOpen !== prevForceOpen) {
    setPrevForceOpen(forceOpen);
    if (forceOpen) setExpanded(true);
  }
  const [rowLimit, setRowLimit] = useState(ROW_LIMIT);
  const [expandedSkips, setExpandedSkips] = useState<Record<string, number>>({});
  const [wrap, setWrap] = useState(true);
  const [openError, setOpenError] = useState('');
  const [patchResult, setPatchResult] = useState<'' | 'copied' | 'failed'>('');
  const patchTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(patchTimerRef.current), []);

  // Compute line diffs lazily when expanded so a batch tool call with dozens of folded diffs
  // spends zero CPU and memory until the reader opens one.
  const diff = useMemo(
    () => (expanded ? buildNumberedDiffRows(oldText, newText, { context: DIFF_CONTEXT, lineLimit: DIFF_LINE_LIMIT }) : null),
    [expanded, oldText, newText],
  );

  useEffect(() => {
    setRowLimit(ROW_LIMIT);
    setExpandedSkips({});
  }, [path, oldText, newText]);

  const canExpandSkip = oldText != null && !partial && !previousOmitted;

  const displayRows = useMemo<DisplayRow[]>(() => {
    if (!diff || diff.tooLarge) return [];
    const out: DisplayRow[] = [];
    const total = diff.rows.length;
    for (let index = 0; index < total; index += 1) {
      const row = diff.rows[index];
      if (row.kind !== 'skip') {
        out.push(row);
        continue;
      }
      const skipKey = `${row.oldStart}:${row.oldEnd}:${row.newStart}:${row.newEnd}`;
      const revealed = canExpandSkip ? (expandedSkips[skipKey] ?? 0) : 0;
      if (!revealed) {
        out.push({ ...row, skipKey });
        continue;
      }
      const position: 'leading' | 'middle' | 'trailing' = index === 0
        ? 'leading'
        : index === total - 1
          ? 'trailing'
          : 'middle';
      const expandedChunk = expandNumberedSkipRow(row, diff.beforeLines, { expanded: revealed, position });
      for (const piece of expandedChunk) {
        if (piece.kind === 'skip') out.push({ ...piece, skipKey });
        else out.push(piece);
      }
    }
    return out;
  }, [diff, canExpandSkip, expandedSkips]);

  const minLimitForSearch = useMemo(() => {
    const trimmed = searchQuery.trim();
    if (!diff || !forceOpen || !trimmed || displayRows.length <= ROW_LIMIT) return ROW_LIMIT;
    const needle = searchCase ? trimmed : trimmed.toLowerCase();
    let lastHit = -1;
    for (let index = displayRows.length - 1; index >= 0; index -= 1) {
      const row = displayRows[index];
      if (row.kind === 'skip') continue;
      const hay = visibleControls(row.text);
      if ((searchCase ? hay : hay.toLowerCase()).includes(needle)) {
        lastHit = index;
        break;
      }
    }
    return lastHit >= ROW_LIMIT ? Math.ceil((lastHit + 1) / ROW_LIMIT) * ROW_LIMIT : ROW_LIMIT;
  }, [forceOpen, searchQuery, searchCase, diff, displayRows]);

  const effectiveLimit = Math.max(rowLimit, minLimitForSearch);
  const shown = diff ? displayRows.slice(0, effectiveLimit) : [];
  const hidden = diff ? displayRows.length - shown.length : 0;

  const language = useMemo(() => languageFromPath(path), [path]);
  const syntaxEligible = Boolean(
    expanded
    && language
    && diff
    && !diff.tooLarge
    && shown.length > 0
    && shown.length <= DIFF_HIGHLIGHT_MAX_ROWS
    && (oldText == null || oldText.length <= DIFF_HIGHLIGHT_MAX_SIDE_CHARS)
    && newText.length <= DIFF_HIGHLIGHT_MAX_SIDE_CHARS,
  );
  const [syntaxLines, setSyntaxLines] = useState<{
    oldLines: HighlightRun[][] | null;
    newLines: HighlightRun[][] | null;
  }>({ oldLines: null, newLines: null });

  useEffect(() => {
    if (!syntaxEligible || !language) {
      setSyntaxLines((prev) => (prev.oldLines || prev.newLines ? { oldLines: null, newLines: null } : prev));
      return undefined;
    }
    const cachedOld = oldText != null ? readHighlight(sessionId, oldText, language) : null;
    const cachedNew = readHighlight(sessionId, newText, language);
    if ((oldText == null || cachedOld) && cachedNew) {
      setSyntaxLines({
        oldLines: cachedOld ? splitHighlightLines(cachedOld) : null,
        newLines: splitHighlightLines(cachedNew),
      });
      return undefined;
    }
    let cancelled = false;
    void import('./acpHighlight').then((module) => Promise.all([
      oldText != null
        ? (cachedOld ? Promise.resolve(cachedOld) : module.highlight(oldText, language).then((runs) => {
            if (runs) writeHighlight(sessionId, oldText, language, runs);
            return runs;
          }))
        : Promise.resolve(null),
      cachedNew
        ? Promise.resolve(cachedNew)
        : module.highlight(newText, language).then((runs) => {
            if (runs) writeHighlight(sessionId, newText, language, runs);
            return runs;
          }),
    ])).then(([oldRuns, newRuns]) => {
      if (cancelled) return;
      setSyntaxLines({
        oldLines: oldRuns ? splitHighlightLines(oldRuns) : null,
        newLines: newRuns ? splitHighlightLines(newRuns) : null,
      });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [syntaxEligible, language, sessionId, oldText, newText]);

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

  const patchLabel = patchResult === 'copied'
    ? t('sessions.acpCopied')
    : patchResult === 'failed'
      ? t('sessions.acpCopyFailed')
      : t('sessions.acpDiffCopyPatch');
  const copyPatchButton = canWrapToggle ? <button
    type="button"
    className={styles.codeToggle}
    data-diff-copy-patch=""
    data-copy-result={patchResult || undefined}
    aria-label={patchLabel}
    title={patchLabel}
    onClick={() => {
      const patch = formatUnifiedPatch(path, oldText, newText, { oldPath });
      void writeClipboard(patch).then((ok) => {
        setPatchResult(ok ? 'copied' : 'failed');
        window.clearTimeout(patchTimerRef.current);
        patchTimerRef.current = window.setTimeout(() => setPatchResult(''), 1600);
      });
    }}
  >
    {patchLabel}
  </button> : null;

  function handleExpandSkip(row: NumberedDiffSkipRow & { skipKey: string }) {
    if (!canExpandSkip) return;
    const step = row.count <= SKIP_EXPAND_STEP ? row.count : SKIP_EXPAND_STEP;
    setExpandedSkips((current) => ({
      ...current,
      [row.skipKey]: (current[row.skipKey] ?? 0) + step,
    }));
    setRowLimit((current) => current + step);
  }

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
          {copyPatchButton}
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
          {copyPatchButton}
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
            {shown.map((row, index) => {
              if (row.kind === 'skip') {
                const step = Math.min(SKIP_EXPAND_STEP, row.count);
                return <div key={`skip:${row.skipKey}:${row.oldStart}`} className={`${styles.diffSkip} ${inspectorStyles.diffSkipRefined}`} role="row">
                  {canExpandSkip
                    ? <button
                      type="button"
                      role="cell"
                      className={styles.diffSkipBtn}
                      data-diff-skip-expand=""
                      aria-label={t('sessions.acpDiffSkipExpandAria', { step, count: row.count })}
                      onClick={() => handleExpandSkip(row)}
                    >
                      <Icon name="chevronsUpDown" size={11} />
                      <span>{t('sessions.acpDiffSkip', { count: row.count })}</span>
                      <span className={styles.diffSkipHint}>{t('sessions.acpDiffSkipExpandHint')}</span>
                    </button>
                    : <span role="cell">{t('sessions.acpDiffSkip', { count: row.count })}</span>}
                </div>;
              }
              const rowSyntax = row.kind === 'delete'
                ? (row.oldLine != null ? syntaxLines.oldLines?.[row.oldLine - 1] : undefined)
                : (row.newLine != null ? syntaxLines.newLines?.[row.newLine - 1] : undefined);
              return <div key={index} className={`${styles.diffRow} ${inspectorStyles.diffRowRefined}`} data-op={row.kind} role="row">
                <span className={`${styles.diffLineNo} ${inspectorStyles.diffLineNoRefined}`} role="cell" aria-label={t('sessions.acpDiffOldLine')}>{row.oldLine ?? ''}</span>
                <span className={`${styles.diffLineNo} ${inspectorStyles.diffLineNoRefined}`} role="cell" aria-label={t('sessions.acpDiffNewLine')}>{row.newLine ?? ''}</span>
                <span className={styles.diffSign} role="cell" aria-label={t(row.kind === 'insert' ? 'sessions.acpDiffInsertLine' : row.kind === 'delete' ? 'sessions.acpDiffDeleteLine' : 'sessions.acpDiffSameLine')}>
                  {row.kind === 'insert' ? '+' : row.kind === 'delete' ? '−' : ' '}
                </span>
                <span className={styles.diffText} role="cell">{renderRowContent(row, searchQuery, searchCase, rowSyntax)}</span>
              </div>;
            })}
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
