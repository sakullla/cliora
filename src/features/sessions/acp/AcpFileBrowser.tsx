import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { writeClipboard } from '../../../lib/clipboard';
import { native, nativeAvailable } from '../../../lib/native';
import type { WorkspaceFileContent, WorkspaceTreeEntry } from '../../../types/workspaceFiles';
import type { HighlightRun } from './acpHighlight';
import { formatLineReference, splitRunsByLine } from './m1Models';
import acpStyles from './acp.module.css';
import styles from './AcpFileBrowser.module.css';

export { formatLineReference, splitRunsByLine };

export type AcpFileBrowserProps = {
  directory: string;
  /** False when session is an unverified SSH host or remote endpoint without local FS access. */
  available?: boolean;
  unavailableReason?: string | null;
  /** Inserts `@relative/path:Lstart-Lend` (or `@relative/path:Lline`) into the ACP composer and focuses it. */
  onInsertReference?: (reference: string) => void;
};

function renderWithSearchMarks(text: string, needle: string, keyPrefix: string) {
  if (!needle) return text;
  const lower = text.toLowerCase();
  const q = needle.toLowerCase();
  if (!q || !lower.includes(q)) return text;
  const parts: Array<ReactNode> = [];
  let cursor = 0;
  let hitIdx = 0;
  while (cursor < text.length) {
    const at = lower.indexOf(q, cursor);
    if (at < 0) {
      parts.push(text.slice(cursor));
      break;
    }
    if (at > cursor) parts.push(text.slice(cursor, at));
    parts.push(<mark key={`${keyPrefix}-m-${hitIdx++}`}>{text.slice(at, at + q.length)}</mark>);
    cursor = at + q.length;
  }
  return parts;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export const AcpFileBrowser = memo(function AcpFileBrowser({
  directory,
  available = true,
  unavailableReason = null,
  onInsertReference,
}: AcpFileBrowserProps) {
  const { t } = useTranslation();
  const [showHidden, setShowHidden] = useState(false);
  const [treeQuery, setTreeQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');

  // Tree state: map from relative dir path ("" for root) -> entries
  const [dirEntries, setDirEntries] = useState<Record<string, WorkspaceTreeEntry[]>>({});
  const [dirTruncated, setDirTruncated] = useState<Record<string, boolean>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [searchResults, setSearchResults] = useState<WorkspaceTreeEntry[] | null>(null);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);

  // Active file viewer state
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<WorkspaceFileContent | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [highlightedLines, setHighlightedLines] = useState<HighlightRun[][] | null>(null);

  // In-file search
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);

  // Line selection (1-based inclusive)
  const [selection, setSelection] = useState<{ anchor: number; end: number } | null>(null);
  const draggingRef = useRef(false);
  const codeScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(treeQuery.trim()), 160);
    return () => window.clearTimeout(timer);
  }, [treeQuery]);

  const loadDirectory = useCallback(async (relPath: string, hidden: boolean) => {
    if (!available || !nativeAvailable || !directory) return;
    setLoadingDirs((prev) => ({ ...prev, [relPath]: true }));
    setTreeError(null);
    try {
      const listing = await native.workspaceListTree(directory, {
        relativePath: relPath || null,
        showHidden: hidden,
      });
      setDirEntries((prev) => ({ ...prev, [relPath]: listing.entries }));
      setDirTruncated((prev) => ({ ...prev, [relPath]: listing.truncated }));
    } catch (err) {
      setTreeError(String((err as { message?: string })?.message ?? err ?? ''));
    } finally {
      setLoadingDirs((prev) => ({ ...prev, [relPath]: false }));
    }
  }, [available, directory]);

  // Reset and load root when directory or showHidden changes
  useEffect(() => {
    setDirEntries({});
    setDirTruncated({});
    setExpandedDirs({});
    setSearchResults(null);
    setTreeError(null);
    setSelectedPath(null);
    setFileContent(null);
    setSelection(null);
    if (available && nativeAvailable && directory) {
      void loadDirectory('', showHidden);
    }
  }, [directory, showHidden, available, loadDirectory]);

  // Filename search mode
  useEffect(() => {
    if (!available || !nativeAvailable || !directory) return;
    if (!debouncedQuery) {
      setSearchResults(null);
      setSearchTruncated(false);
      return;
    }
    let cancelled = false;
    setTreeError(null);
    void native.workspaceListTree(directory, {
      relativePath: null,
      showHidden,
      query: debouncedQuery,
      limit: 200,
    })
      .then((listing) => {
        if (cancelled) return;
        setSearchResults(listing.entries);
        setSearchTruncated(listing.truncated);
      })
      .catch((err) => {
        if (cancelled) return;
        setTreeError(String((err as { message?: string })?.message ?? err ?? ''));
      });
    return () => { cancelled = true; };
  }, [available, directory, showHidden, debouncedQuery]);

  const toggleDirectory = useCallback((relPath: string) => {
    setExpandedDirs((prev) => {
      const nextOpen = !prev[relPath];
      if (nextOpen && !dirEntries[relPath]) {
        void loadDirectory(relPath, showHidden);
      }
      return { ...prev, [relPath]: nextOpen };
    });
  }, [dirEntries, loadDirectory, showHidden]);

  const openFile = useCallback(async (relPath: string) => {
    if (!available || !nativeAvailable || !directory) return;
    setSelectedPath(relPath);
    setFileLoading(true);
    setFileError(null);
    setFileContent(null);
    setHighlightedLines(null);
    setSelection(null);
    setFindQuery('');
    setActiveMatchIdx(0);
    try {
      const result = await native.workspaceReadFile(directory, relPath);
      setFileContent(result);
    } catch (err) {
      setFileError(String((err as { message?: string })?.message ?? err ?? ''));
    } finally {
      setFileLoading(false);
    }
  }, [available, directory]);

  // Syntax highlight lazily using existing acpHighlight engine
  useEffect(() => {
    if (!fileContent || fileContent.status !== 'ok' || !fileContent.content || !fileContent.language) {
      setHighlightedLines(null);
      return;
    }
    let cancelled = false;
    void import('./acpHighlight')
      .then((mod) => mod.highlight(fileContent.content!, fileContent.language!))
      .then((runs) => {
        if (cancelled || !runs) return;
        setHighlightedLines(splitRunsByLine(runs));
      })
      .catch(() => {
        if (!cancelled) setHighlightedLines(null);
      });
    return () => { cancelled = true; };
  }, [fileContent]);

  // Global mouseup clears line drag state
  useEffect(() => {
    const onUp = () => { draggingRef.current = false; };
    window.addEventListener('mouseup', onUp);
    return () => window.removeEventListener('mouseup', onUp);
  }, []);

  const sourceLines = useMemo(() => {
    if (!fileContent || fileContent.status !== 'ok' || fileContent.content == null) return [];
    return fileContent.content.split('\n');
  }, [fileContent]);

  const matchingLineNumbers = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!q || sourceLines.length === 0) return [];
    const hits: number[] = [];
    for (let i = 0; i < sourceLines.length; i += 1) {
      if (sourceLines[i].toLowerCase().includes(q)) {
        hits.push(i + 1);
      }
    }
    return hits;
  }, [sourceLines, findQuery]);

  const activeMatchLine = matchingLineNumbers.length > 0
    ? matchingLineNumbers[activeMatchIdx % matchingLineNumbers.length]
    : null;

  useEffect(() => {
    if (!activeMatchLine || !codeScrollRef.current) return;
    const row = codeScrollRef.current.querySelector<HTMLElement>(`[data-file-line="${activeMatchLine}"]`);
    row?.scrollIntoView({ block: 'center' });
  }, [activeMatchLine, activeMatchIdx]);

  const handleLineMouseDown = (lineNum: number, event: ReactMouseEvent) => {
    event.preventDefault();
    if (event.shiftKey && selection) {
      setSelection({ anchor: selection.anchor, end: lineNum });
      return;
    }
    draggingRef.current = true;
    setSelection({ anchor: lineNum, end: lineNum });
  };

  const handleLineMouseEnter = (lineNum: number) => {
    if (!draggingRef.current) return;
    setSelection((prev) => (prev ? { anchor: prev.anchor, end: lineNum } : { anchor: lineNum, end: lineNum }));
  };

  const selectedRange = useMemo(() => {
    if (!selection) return null;
    const start = Math.min(selection.anchor, selection.end);
    const end = Math.max(selection.anchor, selection.end);
    return { start, end };
  }, [selection]);

  const formattedRef = useMemo(() => {
    if (!selectedPath || !selectedRange) return null;
    return formatLineReference(selectedPath, selectedRange.start, selectedRange.end);
  }, [selectedPath, selectedRange]);

  const handleInsertRange = () => {
    if (!formattedRef || !onInsertReference) return;
    onInsertReference(formattedRef);
  };

  const renderTreeEntries = (relPath: string, depth: number): ReactNode => {
    const entries = dirEntries[relPath];
    if (!entries) return null;
    return (
      <ul className={styles.treeList} role={depth === 0 ? 'tree' : 'group'}>
        {entries.map((entry) => {
          const isDir = entry.kind === 'dir';
          const isOpen = Boolean(expandedDirs[entry.path]);
          const isLoading = Boolean(loadingDirs[entry.path]);
          return (
            <li key={entry.path} role="treeitem" aria-expanded={isDir ? isOpen : undefined}>
              <button
                type="button"
                className={styles.treeRow}
                style={{ paddingLeft: `${8 + depth * 14}px` }}
                data-workspace-entry={entry.path}
                data-entry-kind={entry.kind}
                data-selected={selectedPath === entry.path}
                onClick={() => {
                  if (isDir) toggleDirectory(entry.path);
                  else void openFile(entry.path);
                }}
              >
                <span className={styles.treeChevron}>
                  {isDir ? (
                    <Icon name={isOpen ? 'chevronDown' : 'chevronRight'} size={11} />
                  ) : null}
                </span>
                <Icon name={isDir ? (isOpen ? 'folderOpen' : 'folder') : 'file'} size={13} />
                <span className={styles.treeName}>{entry.name}</span>
                {isLoading && <span className={styles.treePathHint}>…</span>}
              </button>
              {isDir && isOpen && renderTreeEntries(entry.path, depth + 1)}
            </li>
          );
        })}
      </ul>
    );
  };

  if (!available) {
    return (
      <div className={styles.emptyState} data-acp-file-browser-unavailable="">
        <Icon name="folder" size={18} />
        <p>{unavailableReason || t('sessions.acpFilesUnavailable')}</p>
      </div>
    );
  }

  // Code viewer mode when a file is selected
  if (selectedPath) {
    const startOffset = (fileContent?.startLine ?? 1) - 1;
    return (
      <div className={styles.viewer} data-acp-file-viewer={selectedPath}>
        <div className={styles.viewerHeader}>
          <div className={styles.viewerTitle}>
            <button
              type="button"
              className={styles.iconBtn}
              data-acp-file-back=""
              aria-label={t('sessions.acpFilesBackToTree')}
              title={t('sessions.acpFilesBackToTree')}
              onClick={() => {
                setSelectedPath(null);
                setFileContent(null);
                setSelection(null);
              }}
            >
              <Icon name="arrowLeft" size={13} />
            </button>
            <span className={styles.viewerPath} title={selectedPath}>{selectedPath}</span>
          </div>
          {fileContent && (
            <span className={styles.viewerMeta}>{formatBytes(fileContent.sizeBytes)}</span>
          )}
          <button
            type="button"
            className={styles.iconBtn}
            data-acp-file-find-toggle=""
            data-active={findOpen}
            aria-label={t('sessions.acpFilesSearchInFile')}
            title={t('sessions.acpFilesSearchInFile')}
            onClick={() => setFindOpen((v) => !v)}
          >
            <Icon name="search" size={12} />
          </button>
          {onInsertReference && (
            <button
              type="button"
              className={styles.iconBtn}
              data-acp-file-quote-whole=""
              aria-label={t('sessions.acpFilesQuoteFile')}
              title={t('sessions.acpFilesQuoteFile')}
              onClick={() => onInsertReference(`@${selectedPath}`)}
            >
              <Icon name="atSign" size={12} />
            </button>
          )}
          <button
            type="button"
            className={styles.iconBtn}
            aria-label={t('sessions.acpFilesCopyPath')}
            title={t('sessions.acpFilesCopyPath')}
            onClick={() => { void writeClipboard(selectedPath); }}
          >
            <Icon name="copy" size={12} />
          </button>
        </div>

        {findOpen && (
          <div className={styles.findBar} data-acp-file-find-bar="">
            <div className={styles.searchWrap}>
              <Icon name="search" size={11} />
              <input
                type="search"
                className={styles.searchInput}
                data-acp-file-find-input=""
                value={findQuery}
                placeholder={t('sessions.acpFilesSearchInFilePlaceholder')}
                aria-label={t('sessions.acpFilesSearchInFilePlaceholder')}
                autoFocus
                onChange={(e) => {
                  setFindQuery(e.target.value);
                  setActiveMatchIdx(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && matchingLineNumbers.length > 0) {
                    e.preventDefault();
                    setActiveMatchIdx((prev) => (prev + (e.shiftKey ? -1 : 1) + matchingLineNumbers.length) % matchingLineNumbers.length);
                  }
                }}
              />
            </div>
            <span className={styles.findCount} data-acp-file-find-count="">
              {matchingLineNumbers.length > 0
                ? `${(activeMatchIdx % matchingLineNumbers.length) + 1}/${matchingLineNumbers.length}`
                : '0/0'}
            </span>
            <button
              type="button"
              className={styles.iconBtn}
              disabled={matchingLineNumbers.length === 0}
              aria-label="Previous match"
              onClick={() => setActiveMatchIdx((prev) => (prev - 1 + matchingLineNumbers.length) % matchingLineNumbers.length)}
            >
              <Icon name="arrowUp" size={11} />
            </button>
            <button
              type="button"
              className={styles.iconBtn}
              disabled={matchingLineNumbers.length === 0}
              aria-label="Next match"
              onClick={() => setActiveMatchIdx((prev) => (prev + 1) % matchingLineNumbers.length)}
            >
              <Icon name="arrowDown" size={11} />
            </button>
          </div>
        )}

        {formattedRef && (
          <div className={styles.selectionBar} data-acp-file-selection-bar="">
            <span className={styles.selectionRef} data-acp-file-selection-ref="">{formattedRef}</span>
            <div className={styles.selectionActions}>
              {onInsertReference && (
                <button
                  type="button"
                  className={styles.quoteBtn}
                  data-acp-file-insert-ref=""
                  onClick={handleInsertRange}
                >
                  <Icon name="quote" size={11} />
                  <span>{t('sessions.acpFilesInsertToChat')}</span>
                </button>
              )}
              <button
                type="button"
                className={styles.iconBtn}
                aria-label={t('common.dialog.cancel')}
                onClick={() => setSelection(null)}
              >
                <Icon name="close" size={11} />
              </button>
            </div>
          </div>
        )}

        {fileLoading ? (
          <div className={styles.emptyState}>
            <Icon name="refresh" size={16} />
            <p>{t('sessions.acpFilesLoadingFile')}</p>
          </div>
        ) : fileError ? (
          <div className={styles.emptyState} role="alert" data-acp-file-error="">
            <Icon name="alert" size={16} />
            <p>{fileError}</p>
          </div>
        ) : fileContent?.status === 'binary' ? (
          <div className={styles.emptyState} data-acp-file-status="binary">
            <Icon name="file" size={18} />
            <p>{fileContent.reason || t('sessions.acpFilesBinaryNotice')}</p>
          </div>
        ) : fileContent?.status === 'tooLarge' ? (
          <div className={styles.emptyState} data-acp-file-status="tooLarge">
            <Icon name="alert" size={18} />
            <p>{fileContent.reason || t('sessions.acpFilesTooLargeNotice')}</p>
          </div>
        ) : (
          <div ref={codeScrollRef} className={`${styles.codeScroll} ${acpStyles.code}`} data-acp-file-code="">
            <table className={styles.codeTable}>
              <tbody>
                {sourceLines.map((lineText, idx) => {
                  const lineNum = startOffset + idx + 1;
                  const isSelected = Boolean(selectedRange && lineNum >= selectedRange.start && lineNum <= selectedRange.end);
                  const isActiveFind = activeMatchLine === lineNum;
                  const runs = highlightedLines?.[idx];
                  return (
                    <tr
                      key={lineNum}
                      className={styles.codeRow}
                      data-file-line={lineNum}
                      data-selected={isSelected || undefined}
                      data-find-active={isActiveFind || undefined}
                    >
                      <td
                        className={styles.lineNumCell}
                        data-file-line-num={lineNum}
                        title={t('sessions.acpFilesSelectLineHint')}
                        onMouseDown={(e) => handleLineMouseDown(lineNum, e)}
                        onMouseEnter={() => handleLineMouseEnter(lineNum)}
                      >
                        {lineNum}
                      </td>
                      <td className={styles.codeCell}>
                        {runs && runs.length > 0 ? (
                          runs.map((run, rIdx) => (
                            <span key={rIdx} className={run.className || undefined}>
                              {findQuery.trim()
                                ? renderWithSearchMarks(run.text, findQuery.trim(), `${lineNum}-${rIdx}`)
                                : run.text}
                            </span>
                          ))
                        ) : (
                          findQuery.trim()
                            ? renderWithSearchMarks(lineText, findQuery.trim(), `${lineNum}`)
                            : (lineText || ' ')
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  }

  // Directory tree mode
  return (
    <div className={styles.browser} data-acp-file-browser="">
      <div className={styles.toolbar}>
        <div className={styles.searchWrap}>
          <Icon name="search" size={12} />
          <input
            type="search"
            className={styles.searchInput}
            data-acp-file-tree-filter=""
            value={treeQuery}
            placeholder={t('sessions.acpFilesFilterPlaceholder')}
            aria-label={t('sessions.acpFilesFilterPlaceholder')}
            onChange={(e) => setTreeQuery(e.target.value)}
          />
          {treeQuery && (
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={t('sessions.acpProcessFilesFilterClear')}
              onClick={() => setTreeQuery('')}
            >
              <Icon name="close" size={11} />
            </button>
          )}
        </div>
        <button
          type="button"
          className={styles.iconBtn}
          data-acp-file-toggle-hidden=""
          data-active={showHidden}
          aria-pressed={showHidden}
          aria-label={t('sessions.acpFilesToggleHidden')}
          title={t('sessions.acpFilesToggleHidden')}
          onClick={() => setShowHidden((v) => !v)}
        >
          <Icon name={showHidden ? 'eye' : 'eyeOff'} size={12} />
        </button>
        <button
          type="button"
          className={styles.iconBtn}
          data-acp-file-refresh=""
          aria-label={t('sessions.acpFilesRefresh')}
          title={t('sessions.acpFilesRefresh')}
          onClick={() => { void loadDirectory('', showHidden); }}
        >
          <Icon name="refresh" size={12} />
        </button>
      </div>

      {treeError ? (
        <div className={styles.emptyState} role="alert" data-acp-file-tree-error="">
          <Icon name="alert" size={16} />
          <p>{treeError}</p>
        </div>
      ) : searchResults !== null ? (
        <div className={styles.treeBody} data-acp-file-search-results="">
          {searchResults.length === 0 ? (
            <div className={styles.emptyState}>
              <Icon name="search" size={16} />
              <p>{t('sessions.acpFilesSearchEmpty')}</p>
            </div>
          ) : (
            <ul className={styles.treeList}>
              {searchResults.map((entry) => (
                <li key={entry.path}>
                  <button
                    type="button"
                    className={styles.treeRow}
                    data-workspace-entry={entry.path}
                    data-entry-kind={entry.kind}
                    onClick={() => {
                      if (entry.kind === 'file') void openFile(entry.path);
                      else {
                        setTreeQuery('');
                        setExpandedDirs((prev) => ({ ...prev, [entry.path]: true }));
                        void loadDirectory(entry.path, showHidden);
                      }
                    }}
                  >
                    <Icon name={entry.kind === 'dir' ? 'folder' : 'file'} size={13} />
                    <span className={styles.treeName}>{entry.name}</span>
                    {entry.path !== entry.name && (
                      <span className={styles.treePathHint} title={entry.path}>{entry.path}</span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {searchTruncated && (
            <div className={styles.truncatedBanner}>{t('sessions.acpFilesTreeTruncated')}</div>
          )}
        </div>
      ) : loadingDirs[''] && !dirEntries[''] ? (
        <div className={styles.emptyState}>
          <Icon name="refresh" size={16} />
          <p>{t('sessions.acpFilesLoadingTree')}</p>
        </div>
      ) : (dirEntries['']?.length ?? 0) === 0 ? (
        <div className={styles.emptyState}>
          <Icon name="folder" size={18} />
          <p>{t('sessions.acpFilesEmptyDir')}</p>
        </div>
      ) : (
        <div className={styles.treeBody} data-acp-file-tree="">
          {renderTreeEntries('', 0)}
          {dirTruncated[''] && (
            <div className={styles.truncatedBanner}>{t('sessions.acpFilesTreeTruncated')}</div>
          )}
        </div>
      )}
    </div>
  );
});
