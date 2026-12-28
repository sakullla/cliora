import { useMemo, useState } from 'react';
import { buildNumberedDiffRows } from '@cliora/lib/textDiff';
import { useMobileI18n } from '../../i18n/mobileI18n';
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
                  {row.text || ' '}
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
