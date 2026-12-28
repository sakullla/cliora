import { Fragment, useEffect, useMemo, useState } from 'react';
import { buildNumberedDiffRows, type NumberedDiffLineRow } from '@cliora/lib/textDiff';
import { useMobileI18n } from '../../i18n/mobileI18n';
import {
  highlightLinesAsync,
  inferLanguageFromPath,
  runsText,
  type HighlightRun,
} from '../../lib/codeHighlight';
import type { DiffFile } from '../../models/approvalModel';
import styles from './Detail.module.css';

const FIRST_ROWS = 120;

/** The change of one file as it was sent by the CLI. Long lines scroll inside the block only. No path: it is told above. */
export function DiffBlock({ file, path }: { file: DiffFile; path: string | null }) {
  const { t } = useMobileI18n();
  const [all, setAll] = useState(false);
  const diff = useMemo(
    () => (file.isBinary ? null : buildNumberedDiffRows(file.oldText ?? '', file.newText ?? '')),
    [file.isBinary, file.oldText, file.newText],
  );
  const language = useMemo(() => inferLanguageFromPath(path ?? file.path), [path, file.path]);
  const [syntax, setSyntax] = useState<{
    oldText: string;
    newText: string;
    oldLines: HighlightRun[][] | null;
    newLines: HighlightRun[][] | null;
  } | null>(null);

  useEffect(() => {
    if (file.isBinary || !language || diff?.tooLarge) {
      setSyntax(null);
      return;
    }
    const oldText = file.oldText ?? '';
    const newText = file.newText ?? '';
    let cancelled = false;
    void Promise.all([
      oldText ? highlightLinesAsync(oldText, language) : Promise.resolve(null),
      newText ? highlightLinesAsync(newText, language) : Promise.resolve(null),
    ]).then(([oldLines, newLines]) => {
      if (!cancelled) setSyntax({ oldText, newText, oldLines, newLines });
    });
    return () => {
      cancelled = true;
    };
  }, [file.isBinary, file.oldText, file.newText, diff?.tooLarge, language]);

  const activeSyntax =
    syntax && syntax.oldText === (file.oldText ?? '') && syntax.newText === (file.newText ?? '')
      ? syntax
      : null;

  const renderRowCode = (row: NumberedDiffLineRow) => {
    const candidate = activeSyntax
      ? row.kind === 'delete'
        ? (row.oldLine != null ? activeSyntax.oldLines?.[row.oldLine - 1] : null)
        : (row.newLine != null ? activeSyntax.newLines?.[row.newLine - 1] : null)
          ?? (row.oldLine != null ? activeSyntax.oldLines?.[row.oldLine - 1] : null)
      : null;
    if (candidate && candidate.length > 0 && runsText(candidate) === row.text) {
      return candidate.map((run, idx) => (
        run.className
          ? <span key={idx} className={run.className}>{run.text}</span>
          : <Fragment key={idx}>{run.text}</Fragment>
      ));
    }
    return row.text || ' ';
  };

  const rows = diff?.rows ?? [];
  const change =
    file.change === 'add' ? t('chat.diff.added')
      : file.change === 'delete' ? t('chat.diff.deleted')
        : file.change === 'rename' ? t('chat.diff.renamed')
          : null;
  const note =
    file.isBinary ? t('chat.diff.binary')
      : file.truncated ? t(rows.length > 0 ? 'chat.diff.truncated' : 'chat.diff.truncatedAway')
        : diff?.tooLarge ? t('chat.diff.tooLarge')
          : rows.length === 0 ? t('chat.diff.empty')
            : null;
  return (
    <div data-testid="tool-detail-diff">
      <div className={styles.fileHead}>
        {path && (
          <span className={styles.filePath}>
            {file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ${path}` : path}
          </span>
        )}
        {change && <span>{change}</span>}
        {diff && !file.truncated && (
          <span className={styles.counts}>
            {diff.added > 0 && <span className={styles.added}>+{diff.added}</span>}
            {diff.removed > 0 && <span className={styles.removed}>−{diff.removed}</span>}
          </span>
        )}
      </div>
      {note && <p className={styles.fileNote} data-testid="diff-note">{note}</p>}
      {rows.length > 0 && (
        <div className={styles.code} data-swipe-back-ignore="true">
          <div className={styles.lines}>
            {(all ? rows : rows.slice(0, FIRST_ROWS)).map((row, index) =>
              row.kind === 'skip' ? (
                <div key={index} className={styles.skip}>⋯</div>
              ) : (
                <div
                  key={index}
                  className={row.kind === 'insert' ? styles.lineAdded : row.kind === 'delete' ? styles.lineRemoved : styles.line}
                >
                  <span className={styles.sign}>{row.kind === 'insert' ? '+' : row.kind === 'delete' ? '−' : ' '}</span>
                  {renderRowCode(row)}
                </div>
              ),
            )}
          </div>
        </div>
      )}
      {!all && rows.length > FIRST_ROWS && (
        <button type="button" className={styles.textButton} onClick={() => setAll(true)} data-testid="diff-show-all">
          {t('chat.diff.showAll', { count: rows.length })}
        </button>
      )}
    </div>
  );
}
