import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import {
  highlightLinesAsync,
  inferLanguageFromPath,
  type HighlightRun,
} from '../../lib/codeHighlight';
import { remoteRpc } from '../../lib/mobileClient';
import type { CapabilitySet } from '../../models/companionModels';
import {
  classifyWorkspaceFilesError,
  fileBasename,
  formatFileMention,
  formatFileSize,
  formatLineRange,
  formatLineSnippetReference,
  mergeFilePages,
  toggleLineSelection,
  WORKSPACE_FILE_PAGE_LINES,
  type LineSelectionRange,
  type LoadedFilePages,
  type WorkspaceFileErrorKind,
} from '../../models/workspaceFilesModel';
import type { WorkspaceFileContent } from '../../types/companion';
import { copyTextToClipboard } from '../clipboard';
import { Button, MoreMenu, PageHeader, type MenuAction } from '../ui';
import styles from './Files.module.css';

type FileViewerPageProps = {
  sessionId: string;
  hostId: string | null;
  path: string;
  capabilities: CapabilitySet;
  embedded?: boolean;
  onInsertToDraft?: (text: string) => void;
  onBack: () => void;
  onToast: (message: string) => void;
};

export function FileViewerPage({
  sessionId,
  hostId,
  path,
  capabilities,
  embedded = false,
  onInsertToDraft,
  onBack,
  onToast,
}: FileViewerPageProps) {
  const { t } = useMobileI18n();
  const [meta, setMeta] = useState<WorkspaceFileContent | null>(null);
  const [pages, setPages] = useState<LoadedFilePages | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [errorKind, setErrorKind] = useState<WorkspaceFileErrorKind | null>(null);
  const [wrap, setWrap] = useState(false);
  const [selection, setSelection] = useState<LineSelectionRange | null>(null);
  const [highlighted, setHighlighted] = useState<{
    text: string;
    language: string;
    lines: HighlightRun[][] | null;
  } | null>(null);
  const seqRef = useRef(0);

  const loadInitial = useCallback(async () => {
    const id = ++seqRef.current;
    if (!capabilities.isConnected) {
      setLoading(false);
      setErrorKind('offline');
      return;
    }
    setLoading(true);
    setLoadingMore(false);
    setErrorKind(null);
    setSelection(null);
    try {
      const file = await remoteRpc.workspaceReadFile(sessionId, path, {
        startLine: 1,
        maxLines: WORKSPACE_FILE_PAGE_LINES,
        hostId,
      });
      if (seqRef.current !== id) return;
      setMeta(file);
      setPages(file.status === 'ok' ? mergeFilePages(null, file) : null);
      setErrorKind(null);
    } catch (failure) {
      if (seqRef.current !== id) return;
      setErrorKind(classifyWorkspaceFilesError(failure));
    } finally {
      if (seqRef.current === id) setLoading(false);
    }
  }, [capabilities.isConnected, hostId, path, sessionId]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  const loadMore = useCallback(async () => {
    if (!pages || !pages.truncated || loadingMore) return;
    const id = seqRef.current;
    setLoadingMore(true);
    try {
      const nextStart = pages.endLine + 1;
      const nextPage = await remoteRpc.workspaceReadFile(sessionId, path, {
        startLine: nextStart,
        maxLines: WORKSPACE_FILE_PAGE_LINES,
        hostId,
      });
      if (seqRef.current !== id) return;
      if (nextPage.status === 'ok') {
        setPages((prev) => mergeFilePages(prev, nextPage));
      }
    } catch (failure) {
      if (seqRef.current !== id) return;
      onToast(t(`files.error.${classifyWorkspaceFilesError(failure)}`));
    } finally {
      if (seqRef.current === id) setLoadingMore(false);
    }
  }, [hostId, loadingMore, onToast, pages, path, sessionId, t]);

  const joinedText = useMemo(() => (pages ? pages.lines.join('\n') : ''), [pages]);
  const language = useMemo(
    () => meta?.language || inferLanguageFromPath(path),
    [meta?.language, path],
  );

  useEffect(() => {
    if (!joinedText || !language || meta?.status !== 'ok') {
      setHighlighted(null);
      return;
    }
    let cancelled = false;
    void highlightLinesAsync(joinedText, language).then((lines) => {
      if (!cancelled) setHighlighted({ text: joinedText, language, lines });
    });
    return () => {
      cancelled = true;
    };
  }, [joinedText, language, meta?.status]);

  const activeLines =
    highlighted && highlighted.text === joinedText && highlighted.language === language
      ? highlighted.lines
      : null;

  const title = fileBasename(path) || path;
  const canWriteDraft = !capabilities.isReadOnly && Boolean(onInsertToDraft);
  const baseLine = pages?.startLine && pages.startLine > 0 ? pages.startLine : 1;

  const copyText = async (text: string) => {
    const ok = await copyTextToClipboard(text);
    onToast(ok ? t('common.copied') : t('common.copyFailed'));
  };

  const insertMention = () => {
    if (!onInsertToDraft) return;
    const mention = formatFileMention(path);
    if (mention) onInsertToDraft(mention);
  };

  const insertSelection = () => {
    if (!onInsertToDraft || !selection || !pages) return;
    const ref = formatLineSnippetReference({
      path,
      startLine: selection.start,
      endLine: selection.end,
      lines: pages.lines,
      baseLine,
      language,
    });
    if (ref) onInsertToDraft(ref);
  };

  const copySelection = async () => {
    if (!selection || !pages) return;
    const startIdx = Math.max(0, selection.start - baseLine);
    const endIdx = Math.min(pages.lines.length - 1, selection.end - baseLine);
    const snippet = pages.lines.slice(startIdx, endIdx + 1).join('\n');
    await copyText(snippet);
  };

  const menuActions: MenuAction[] = [
    {
      id: 'wrap',
      label: wrap ? t('changes.wrapOff') : t('changes.wrapOn'),
      onSelect: () => setWrap((prev) => !prev),
    },
    ...(canWriteDraft
      ? [{
          id: 'mention',
          label: t('files.insertMention'),
          onSelect: insertMention,
        }]
      : []),
    {
      id: 'copy-path',
      label: t('files.copyPath'),
      onSelect: () => void copyText(path),
    },
    ...(meta?.status === 'ok' && joinedText
      ? [{
          id: 'copy-code',
          label: t('files.copyCode'),
          onSelect: () => void copyText(joinedText),
        }]
      : []),
    {
      id: 'refresh',
      label: t('common.refresh'),
      onSelect: () => void loadInitial(),
    },
  ];

  const retryable = errorKind === 'offline' || errorKind === 'unknown' || errorKind === 'not_found';
  const rangeLabel = selection ? formatLineRange(selection) : '';
  const showFooter =
    meta?.status === 'ok'
    && ((canWriteDraft) || (capabilities.isReadOnly && selection !== null));

  const renderBody = () => {
    if (errorKind) {
      return (
        <div className={styles.state} data-testid="files-viewer-error">
          <div className={styles.stateTitle}>{t('files.fileLoadFailed')}</div>
          <p className={styles.stateDetail}>{t(`files.error.${errorKind}`)}</p>
          {retryable && (
            <div className={styles.stateAction}>
              <Button onClick={() => void loadInitial()} data-testid="files-viewer-retry-btn">
                {t('common.retry')}
              </Button>
            </div>
          )}
        </div>
      );
    }
    if (loading || !meta) {
      return (
        <div className={styles.state}>
          <div className={styles.stateTitle}>{t('common.loading')}</div>
        </div>
      );
    }
    if (meta.status === 'binary') {
      return (
        <div className={styles.state} data-testid="files-viewer-binary">
          <div className={styles.stateTitle}>{t('files.binary')}</div>
          {meta.sizeBytes > 0 && <p className={styles.stateDetail}>{formatFileSize(meta.sizeBytes)}</p>}
        </div>
      );
    }
    if (meta.status === 'tooLarge') {
      return (
        <div className={styles.state} data-testid="files-viewer-too-large">
          <div className={styles.stateTitle}>
            {t('files.tooLarge', { size: formatFileSize(meta.sizeBytes) })}
          </div>
        </div>
      );
    }
    if (!pages || pages.lines.length === 0) {
      return (
        <div className={styles.state} data-testid="files-viewer-empty">
          <div className={styles.stateTitle}>{t('files.emptyFile')}</div>
        </div>
      );
    }

    return (
      <>
        <div
          role="grid"
          aria-label={t('files.codeLabel', { file: title })}
          className={`${styles.codeLines} ${wrap ? '' : styles.noWrap}`}
          data-testid="files-viewer-lines"
        >
          {pages.lines.map((lineText, idx) => {
            const lineNo = baseLine + idx;
            const selected = Boolean(selection && lineNo >= selection.start && lineNo <= selection.end);
            const runs = activeLines?.[idx];
            return (
              <div
                key={lineNo}
                role="row"
                aria-selected={selected}
                className={`${styles.codeLine} ${selected ? styles.codeLineSelected : ''}`}
                onClick={() => {
                  if (window.getSelection()?.toString()) return;
                  setSelection((prev) => toggleLineSelection(prev, lineNo));
                }}
                data-line={lineNo}
                data-testid={`files-code-line-${lineNo}`}
              >
                <span role="rowheader" className={styles.lineNumber}>{lineNo}</span>
                <span role="gridcell" className={styles.lineCode}>
                  {runs && runs.length > 0
                    ? runs.map((run, rIdx) => (
                      run.className
                        ? <span key={rIdx} className={run.className}>{run.text}</span>
                        : <Fragment key={rIdx}>{run.text}</Fragment>
                    ))
                    : lineText || ' '}
                </span>
              </div>
            );
          })}
        </div>
        {pages.truncated && (
          <div className={styles.loadMoreWrap}>
            <Button
              variant="secondary"
              block
              disabled={loadingMore}
              onClick={() => void loadMore()}
              data-testid="files-load-more-btn"
            >
              {loadingMore
                ? t('common.loading')
                : t('files.loadMoreLines', { loaded: pages.endLine, total: pages.totalLines })}
            </Button>
          </div>
        )}
      </>
    );
  };

  return (
    <section className={styles.viewerPage} data-testid="workspace-file-viewer">
      <PageHeader
        title={title}
        onBack={onBack}
        backTestId="files-viewer-back-btn"
        titleTestId="files-viewer-title"
        actions={<MoreMenu testId="files-viewer-more" groups={[{ actions: menuActions }]} />}
      />
      <main
        className={styles.viewerBody}
        data-toast-room
        data-swipe-back-ignore={wrap ? undefined : 'true'}
      >
        <div className={styles.viewerTop}>
          <div className={styles.metaRow}>
            <span className={styles.filePath} data-testid="files-viewer-path">{path}</span>
            <span className={styles.metaInfo}>
              {capabilities.isReadOnly ? t('files.readonlyBadge') : null}
              {capabilities.isReadOnly && pages?.totalLines ? ' · ' : null}
              {pages?.totalLines ? t('files.lineCount', { count: pages.totalLines }) : null}
            </span>
          </div>
          {pages && pages.truncated && (
            <div className={styles.notice} data-testid="files-viewer-truncated">
              {t('files.truncatedNotice', {
                start: pages.startLine,
                end: pages.endLine,
                total: pages.totalLines,
              })}
            </div>
          )}
          {meta?.status === 'ok' && pages && pages.lines.length > 0 && (
            <div className={styles.selectionHint} data-testid="files-viewer-selection-hint">
              {selection
                ? t('files.selectedLines', { range: rangeLabel })
                : t('files.selectHint')}
            </div>
          )}
        </div>
        {renderBody()}
      </main>

      {showFooter && (
        <footer className={styles.viewerFooter} data-testid="files-viewer-footer">
          {selection && (
            <Button
              variant="secondary"
              onClick={() => setSelection(null)}
              data-testid="files-clear-selection-btn"
            >
              {t('files.clearSelection')}
            </Button>
          )}
          {canWriteDraft ? (
            selection ? (
              <Button
                variant={embedded ? 'secondary' : 'primary'}
                onClick={insertSelection}
                data-testid="files-insert-selection-btn"
              >
                {t('files.insertSelection', { range: rangeLabel })}
              </Button>
            ) : (
              <Button
                variant={embedded ? 'secondary' : 'primary'}
                onClick={insertMention}
                data-testid="files-insert-mention-btn"
              >
                {t('files.insertMention')}
              </Button>
            )
          ) : selection ? (
            <Button
              variant="secondary"
              onClick={() => void copySelection()}
              data-testid="files-copy-selection-btn"
            >
              {t('files.copySelection')}
            </Button>
          ) : null}
        </footer>
      )}
    </section>
  );
}
