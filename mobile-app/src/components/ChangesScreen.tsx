import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { buildNumberedDiffRows, type NumberedDiffLineRow } from '@cliora/lib/textDiff';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import { normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import { disambiguateDiffPaths } from '../models/companionModels';
import { fetchReviewSources } from '../models/diffReviewHelper';
import type { AcpWorktreeChanges, AcpWorktreeFileDiff } from '../types/companion';
import { IconChevronLeft, IconChevronRight, IconRefresh } from './Icons';
import styles from './ChangesScreen.module.css';

type ChangesScreenProps = {
  sessionId: string;
  hostId?: string | null;
  refreshToken: number;
  initialPath?: string | null;
  onBack: () => void;
};

function statusLetter(status: string): string {
  const s = (status || '').toLowerCase();
  if (s.includes('add') || s === 'a' || s === 'untracked' || s === '?') return 'A';
  if (s.includes('del') || s === 'd') return 'D';
  if (s.includes('ren') || s === 'r') return 'R';
  return 'M';
}

function renderDiffLineContent(row: NumberedDiffLineRow) {
  if (row.pieces && row.pieces.length > 0) {
    return row.pieces.map((piece, idx) => {
      if (piece.op === 'insert') {
        return (
          <span key={idx} className={styles.wordIns}>
            {piece.text}
          </span>
        );
      }
      if (piece.op === 'delete') {
        return (
          <span key={idx} className={styles.wordDel}>
            {piece.text}
          </span>
        );
      }
      return <Fragment key={idx}>{piece.text}</Fragment>;
    });
  }
  return row.text || ' ';
}

/**
 * Portrait-friendly 2-step Changes Viewer:
 * Step 1: Clean list of changed files with +/- stats.
 * Step 2: Tap a file to view a legible portrait Unified Diff.
 */
export function ChangesScreen({
  sessionId,
  hostId,
  refreshToken,
  initialPath = null,
  onBack,
}: ChangesScreenProps) {
  const { t } = useMobileI18n();
  const [changes, setChanges] = useState<AcpWorktreeChanges | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedPath, setSelectedPath] = useState<string | null>(initialPath);
  const [fileDiff, setFileDiff] = useState<AcpWorktreeFileDiff | null>(null);
  const [fileTexts, setFileTexts] = useState<{ before: string | null; after: string } | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [wrapLines, setWrapLines] = useState(true);

  useBackHandler(
    BACK_PRIORITY.SESSION_SUBVIEW,
    true,
    () => {
      if (selectedPath) {
        setSelectedPath(null);
        return true;
      }
      onBack();
      return true;
    },
    { swipeBack: true, id: selectedPath ? 'changes-diff-file' : 'changes-files-list' },
  );

  const loadFiles = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await remoteRpc.acpGetWorktreeDiff(sessionId, hostId);
      setChanges(res);
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setLoading(false);
    }
  }, [sessionId, hostId]);

  useEffect(() => {
    void loadFiles();
  }, [loadFiles, refreshToken]);

  const loadFileDiff = useCallback(
    async (path: string) => {
      setFileLoading(true);
      setFileError(null);
      try {
        const { wt, texts } = await fetchReviewSources(sessionId, path, hostId);
        setFileDiff(wt);
        setFileTexts(texts);
      } catch (err) {
        setFileDiff(null);
        setFileTexts(null);
        setFileError(normalizeCommandError(err).message);
      } finally {
        setFileLoading(false);
      }
    },
    [sessionId, hostId],
  );

  useEffect(() => {
    if (!selectedPath) {
      setFileDiff(null);
      setFileTexts(null);
      setFileError(null);
      return;
    }
    void loadFileDiff(selectedPath);
  }, [selectedPath, loadFileDiff, refreshToken]);

  const files = changes?.files ?? [];
  const pathDisplayMap = useMemo(
    () => disambiguateDiffPaths(files.map((f) => f.path)),
    [files],
  );

  const diffRows = useMemo(() => {
    if (!fileTexts) return [];
    return buildNumberedDiffRows(fileTexts.before, fileTexts.after).rows;
  }, [fileTexts]);

  // Step 2: Portrait Unified Diff
  if (selectedPath) {
    const label = pathDisplayMap.get(selectedPath)?.label ?? selectedPath.split('/').pop() ?? selectedPath;

    return (
      <div className={styles.page} data-testid="changes-diff-view">
        <header className={styles.header}>
          <button
            type="button"
            className={styles.backBtn}
            onClick={() => setSelectedPath(null)}
            aria-label={t('common.back')}
            data-testid="changes-diff-back-btn"
          >
            <IconChevronLeft size={22} />
          </button>
          <div className={styles.headerTitleWrap}>
            <div className={styles.headerTitle}>{label}</div>
            <div className={styles.headerSub}>{selectedPath}</div>
          </div>
          <button
            type="button"
            className={styles.toggleBtn}
            onClick={() => setWrapLines((w) => !w)}
            data-testid="changes-wrap-toggle"
          >
            {wrapLines ? t('changes.wrap') : t('changes.scroll')}
          </button>
        </header>

        <main className={styles.diffBody} data-swipe-back-ignore={!wrapLines ? 'true' : undefined}>
          {fileLoading ? (
            <div className={styles.stateBox}>{t('common.loading')}</div>
          ) : fileError ? (
            <div className={styles.stateBox}>
              <div className={styles.errorTitle}>{t('changes.fileLoadFailed')}</div>
              <div className={styles.errorDetail}>{fileError}</div>
              <button
                type="button"
                className={styles.retryBtn}
                onClick={() => void loadFileDiff(selectedPath)}
              >
                {t('common.retry')}
              </button>
            </div>
          ) : fileDiff?.isBinary ? (
            <div className={styles.stateBox}>{t('changes.binary')}</div>
          ) : (
            <>
              {fileDiff?.truncated && (
                <div className={styles.noticeStrip}>{t('changes.truncated')}</div>
              )}
              <div className={`${styles.diffList} ${wrapLines ? styles.diffWrap : styles.diffScroll}`}>
                {diffRows.map((row, idx) => {
                  if (row.kind === 'skip') {
                    return (
                      <div key={`skip-${idx}`} className={styles.hunkRow}>
                        ··· {row.count} lines hidden ···
                      </div>
                    );
                  }
                  const toneClass =
                    row.kind === 'insert'
                      ? styles.rowAdd
                      : row.kind === 'delete'
                        ? styles.rowDel
                        : styles.rowCtx;
                  const sign = row.kind === 'insert' ? '+' : row.kind === 'delete' ? '-' : ' ';
                  const lineNum = row.kind === 'delete' ? row.oldLine : row.newLine ?? row.oldLine;

                  return (
                    <div key={idx} className={`${styles.diffRow} ${toneClass}`}>
                      <span className={styles.lineNum}>{lineNum ?? ''}</span>
                      <span className={styles.lineSign}>{sign}</span>
                      <span className={styles.lineCode}>{renderDiffLineContent(row)}</span>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </main>
      </div>
    );
  }

  // Step 1: Changed Files List
  return (
    <div className={styles.page} data-testid="changes-files-view">
      <header className={styles.header}>
        <button
          type="button"
          className={styles.backBtn}
          onClick={onBack}
          aria-label={t('common.back')}
          data-testid="changes-back-btn"
        >
          <IconChevronLeft size={22} />
        </button>
        <div className={styles.headerTitleWrap}>
          <div className={styles.headerTitle}>{t('changes.title')}</div>
          {files.length > 0 && (
            <div className={styles.headerSub}>
              {t('changes.fileCount', { count: files.length })}
            </div>
          )}
        </div>
        <button
          type="button"
          className={styles.iconBtn}
          onClick={() => void loadFiles()}
          aria-label={t('common.refresh')}
          data-testid="changes-refresh-btn"
        >
          <IconRefresh size={18} />
        </button>
      </header>

      <main className={styles.listBody}>
        {loading ? (
          <div className={styles.stateBox}>{t('common.loading')}</div>
        ) : error ? (
          <div className={styles.stateBox} data-testid="changes-error">
            <div className={styles.errorTitle}>{t('changes.loadFailed')}</div>
            <div className={styles.errorDetail}>{error}</div>
            <button
              type="button"
              className={styles.retryBtn}
              onClick={() => void loadFiles()}
              data-testid="changes-retry-btn"
            >
              {t('common.retry')}
            </button>
          </div>
        ) : files.length === 0 ? (
          <div className={styles.stateBox} data-testid="changes-empty">
            <div className={styles.emptyTitle}>{t('changes.empty')}</div>
            <div className={styles.emptyHint}>{t('changes.emptyHint')}</div>
          </div>
        ) : (
          <div className={styles.fileCard} data-testid="changes-file-list">
            {files.map((file) => {
              const info = pathDisplayMap.get(file.path);
              const letter = statusLetter(file.status);
              return (
                <button
                  key={file.path}
                  type="button"
                  className={styles.fileRow}
                  onClick={() => setSelectedPath(file.path)}
                  data-testid={`changes-file-${file.path}`}
                >
                  <span
                    className={`${styles.letter} ${
                      letter === 'A'
                        ? styles.letterAdd
                        : letter === 'D'
                          ? styles.letterDel
                          : styles.letterMod
                    }`}
                  >
                    {letter}
                  </span>
                  <span className={styles.fileMeta}>
                    <span className={styles.fileName}>{info?.label ?? file.path}</span>
                    <span className={styles.filePath}>{file.path}</span>
                  </span>
                  <span className={styles.stats}>
                    {(file.additions ?? 0) > 0 && (
                      <span className={styles.statAdd}>+{file.additions}</span>
                    )}
                    {(file.deletions ?? 0) > 0 && (
                      <span className={styles.statDel}>-{file.deletions}</span>
                    )}
                  </span>
                  <IconChevronRight size={16} className={styles.chevron} />
                </button>
              );
            })}
          </div>
        )}
      </main>
    </div>
  );
}
