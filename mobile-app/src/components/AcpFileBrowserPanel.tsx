import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  HIGHLIGHT_LIMIT,
  highlight,
  highlightLanguage,
  type HighlightRun,
} from '@cliora/features/sessions/acp/acpHighlight';
import { useMobileI18n } from '../i18n/mobileI18n';
import {
  isUnsupportedHostMethodError,
  normalizeCommandError,
  remoteRpc,
} from '../lib/mobileClient';
import { formatWorkspaceLineRangeMention } from '../models/companionModels';
import type {
  WorkspaceFileContent,
  WorkspaceTreeEntry,
  WorkspaceTreeListing,
} from '../types/companion';
import {
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconFile,
  IconFolder,
  IconRefresh,
  IconSearch,
} from './Icons';
import { renderSearchMarkedText } from './MarkdownContent';

type AcpFileBrowserPanelProps = {
  sessionId: string;
  canInsertRef: boolean;
  onInsertLineRef: (mentionText: string, relativePath: string) => void;
  onToast?: (message: string) => void;
};

type DirCacheEntry = {
  loading: boolean;
  listing: WorkspaceTreeListing | null;
  error: string | null;
};

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Splits flat Lezer highlight runs across `\n` boundaries so each numbered line renders cleanly. */
function splitRunsByLine(runs: readonly HighlightRun[]): HighlightRun[][] {
  const lines: HighlightRun[][] = [[]];
  for (const run of runs) {
    const parts = run.text.split('\n');
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) lines.push([]);
      if (parts[i].length > 0) {
        lines[lines.length - 1].push({ text: parts[i], className: run.className });
      }
    }
  }
  return lines;
}

export function AcpFileBrowserPanel({
  sessionId,
  canInsertRef,
  onInsertLineRef,
  onToast,
}: AcpFileBrowserPanelProps) {
  const { t } = useMobileI18n();
  const [showHidden, setShowHidden] = useState(false);
  const [treeQuery, setTreeQuery] = useState('');
  const [unsupported, setUnsupported] = useState(false);
  const [dirCache, setDirCache] = useState<Record<string, DirCacheEntry>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});

  // File viewer state
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<WorkspaceFileContent | null>(null);
  const [highlightedLines, setHighlightedLines] = useState<HighlightRun[][] | null>(null);

  // In-file search
  const [fileSearch, setFileSearch] = useState('');
  const [fileSearchIdx, setFileSearchIdx] = useState(0);

  // Line range selection (1-based line numbers)
  const [anchorLine, setAnchorLine] = useState<number | null>(null);
  const [endLine, setEndLine] = useState<number | null>(null);

  const codeViewerRef = useRef<HTMLDivElement | null>(null);

  const loadDirectory = useCallback(
    async (relativePath: string, queryOverride?: string, hiddenOverride?: boolean) => {
      const hidden = hiddenOverride ?? showHidden;
      const query = (queryOverride ?? treeQuery).trim();
      const cacheKey = `${hidden ? '1' : '0'}:${query}:${relativePath}`;
      setDirCache((prev) => ({
        ...prev,
        [cacheKey]: {
          loading: true,
          listing: prev[cacheKey]?.listing ?? null,
          error: null,
        },
      }));
      try {
        const listing = await remoteRpc.workspaceListTree(sessionId, {
          relativePath: relativePath || null,
          showHidden: hidden,
          query: query || null,
          limit: 200,
        });
        setUnsupported(false);
        setDirCache((prev) => ({
          ...prev,
          [cacheKey]: { loading: false, listing, error: null },
        }));
      } catch (err) {
        if (isUnsupportedHostMethodError(err)) {
          setUnsupported(true);
          setDirCache((prev) => ({
            ...prev,
            [cacheKey]: { loading: false, listing: null, error: null },
          }));
        } else {
          setDirCache((prev) => ({
            ...prev,
            [cacheKey]: {
              loading: false,
              listing: prev[cacheKey]?.listing ?? null,
              error: normalizeCommandError(err).message,
            },
          }));
        }
      }
    },
    [sessionId, showHidden, treeQuery],
  );

  // Load root listing on session / filter / showHidden change
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadDirectory('');
    }, treeQuery.trim() ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [loadDirectory, treeQuery, showHidden, sessionId]);

  const openFile = useCallback(
    async (relativePath: string) => {
      setSelectedPath(relativePath);
      setFileLoading(true);
      setFileError(null);
      setFileContent(null);
      setHighlightedLines(null);
      setAnchorLine(null);
      setEndLine(null);
      setFileSearch('');
      setFileSearchIdx(0);

      try {
        const content = await remoteRpc.workspaceReadFile(sessionId, relativePath);
        setFileContent(content);
      } catch (err) {
        if (isUnsupportedHostMethodError(err)) {
          setUnsupported(true);
        } else {
          setFileError(normalizeCommandError(err).message);
        }
      } finally {
        setFileLoading(false);
      }
    },
    [sessionId],
  );

  const rawLines = useMemo(() => {
    if (!fileContent || fileContent.status !== 'ok' || fileContent.content == null) {
      return [];
    }
    return fileContent.content.replace(/\r\n/g, '\n').split('\n');
  }, [fileContent]);

  const startLineOffset = fileContent?.startLine ?? 1;

  // Lazy Lezer syntax highlighting for loaded file
  useEffect(() => {
    if (!fileContent || fileContent.status !== 'ok' || !fileContent.content) {
      setHighlightedLines(null);
      return;
    }
    const ext = fileContent.path.includes('.')
      ? fileContent.path.slice(fileContent.path.lastIndexOf('.') + 1)
      : null;
    const lang = highlightLanguage(fileContent.language ?? ext);
    if (!lang || fileContent.content.length > HIGHLIGHT_LIMIT) {
      setHighlightedLines(null);
      return;
    }
    let cancelled = false;
    void highlight(fileContent.content.replace(/\r\n/g, '\n'), lang)
      .then((runs) => {
        if (!cancelled && runs) {
          setHighlightedLines(splitRunsByLine(runs));
        }
      })
      .catch(() => {
        if (!cancelled) setHighlightedLines(null);
      });
    return () => {
      cancelled = true;
    };
  }, [fileContent]);

  // In-file keyword search matches (line indices)
  const matchingLineIndices = useMemo(() => {
    const q = fileSearch.trim().toLowerCase();
    if (!q || rawLines.length === 0) return [];
    const hits: number[] = [];
    for (let i = 0; i < rawLines.length; i += 1) {
      if (rawLines[i].toLowerCase().includes(q)) {
        hits.push(i);
      }
    }
    return hits;
  }, [rawLines, fileSearch]);

  useEffect(() => {
    setFileSearchIdx(0);
  }, [fileSearch, selectedPath]);

  const activeMatchLineIdx =
    matchingLineIndices.length > 0
      ? matchingLineIndices[Math.min(fileSearchIdx, matchingLineIndices.length - 1)]
      : null;

  useEffect(() => {
    if (activeMatchLineIdx == null || !codeViewerRef.current) return;
    const lineNum = startLineOffset + activeMatchLineIdx;
    const row = codeViewerRef.current.querySelector<HTMLElement>(`[data-file-line="${lineNum}"]`);
    row?.scrollIntoView({ behavior: 'instant', block: 'center' });
  }, [activeMatchLineIdx, startLineOffset]);

  const handleToggleDir = (entry: WorkspaceTreeEntry) => {
    const nextOpen = !expandedDirs[entry.path];
    setExpandedDirs((prev) => ({ ...prev, [entry.path]: nextOpen }));
    if (nextOpen) {
      const cacheKey = `${showHidden ? '1' : '0'}:${treeQuery.trim()}:${entry.path}`;
      if (!dirCache[cacheKey]?.listing && !dirCache[cacheKey]?.loading) {
        void loadDirectory(entry.path);
      }
    }
  };

  const handleSelectLine = (lineNumber: number) => {
    if (anchorLine === null) {
      setAnchorLine(lineNumber);
      setEndLine(lineNumber);
    } else if (anchorLine === lineNumber && endLine === lineNumber) {
      setAnchorLine(null);
      setEndLine(null);
    } else if (anchorLine === endLine) {
      setEndLine(lineNumber);
    } else {
      setAnchorLine(lineNumber);
      setEndLine(lineNumber);
    }
  };

  const selectionBounds = useMemo(() => {
    if (anchorLine == null) return null;
    const b = endLine ?? anchorLine;
    return { start: Math.min(anchorLine, b), end: Math.max(anchorLine, b) };
  }, [anchorLine, endLine]);

  const mentionPreview = useMemo(() => {
    if (!selectedPath || !selectionBounds) return null;
    return formatWorkspaceLineRangeMention(
      selectedPath,
      selectionBounds.start,
      selectionBounds.end,
    );
  }, [selectedPath, selectionBounds]);

  const handleQuoteSelection = () => {
    if (!selectedPath || !mentionPreview) return;
    onInsertLineRef(mentionPreview, selectedPath);
    onToast?.(t('files.quotedToast', { ref: mentionPreview }));
  };

  const rootCacheKey = `${showHidden ? '1' : '0'}:${treeQuery.trim()}:`;
  const rootEntry = dirCache[rootCacheKey];

  const renderTreeEntries = (entries: readonly WorkspaceTreeEntry[], depth: number) => {
    return entries.map((entry) => {
      if (entry.kind === 'dir') {
        const isOpen = Boolean(expandedDirs[entry.path]);
        const childKey = `${showHidden ? '1' : '0'}:${treeQuery.trim()}:${entry.path}`;
        const childState = dirCache[childKey];
        return (
          <div key={entry.path} className="file-tree__branch">
            <button
              type="button"
              className="file-tree__row file-tree__row--dir"
              style={{ paddingLeft: `${10 + depth * 14}px` }}
              aria-expanded={isOpen}
              onClick={() => handleToggleDir(entry)}
              data-testid={`file-tree-dir-${entry.path}`}
            >
              <span className="file-tree__chev" aria-hidden="true">
                {isOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
              </span>
              <IconFolder size={14} />
              <span className="file-tree__name">{entry.name}</span>
            </button>
            {isOpen && (
              <div className="file-tree__children">
                {childState?.loading ? (
                  <div
                    className="meta-text file-tree__status"
                    style={{ paddingLeft: `${26 + depth * 14}px` }}
                  >
                    {t('common.loading')}
                  </div>
                ) : childState?.error ? (
                  <div
                    className="meta-text file-tree__status"
                    style={{ paddingLeft: `${26 + depth * 14}px` }}
                  >
                    {childState.error}
                  </div>
                ) : childState?.listing && childState.listing.entries.length > 0 ? (
                  renderTreeEntries(childState.listing.entries, depth + 1)
                ) : (
                  <div
                    className="meta-text file-tree__status"
                    style={{ paddingLeft: `${26 + depth * 14}px` }}
                  >
                    {t('files.empty')}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      }

      const active = selectedPath === entry.path;
      return (
        <button
          key={entry.path}
          type="button"
          className={`file-tree__row file-tree__row--file ${active ? 'is-active' : ''}`}
          style={{ paddingLeft: `${24 + depth * 14}px` }}
          onClick={() => void openFile(entry.path)}
          data-testid={`file-tree-file-${entry.path}`}
        >
          <IconFile size={13} />
          <span className="file-tree__name">{entry.name}</span>
          {entry.sizeBytes != null && (
            <span className="file-tree__size">{formatByteSize(entry.sizeBytes)}</span>
          )}
        </button>
      );
    });
  };

  if (unsupported) {
    return (
      <div className="view-stack" data-testid="acp-files-panel">
        <div className="notice-box notice-box--info" data-testid="files-unsupported-notice">
          {t('files.unsupportedHost')}
        </div>
      </div>
    );
  }

  return (
    <div className="view-stack files-panel" data-testid="acp-files-panel">
      {selectedPath ? (
        <div className="card file-viewer" data-testid="files-code-viewer">
          <div className="file-viewer__header">
            <button
              type="button"
              className="btn btn--xs btn--ghost"
              onClick={() => {
                setSelectedPath(null);
                setFileContent(null);
                setAnchorLine(null);
                setEndLine(null);
              }}
              data-testid="files-back-to-tree-btn"
            >
              <IconChevronLeft size={13} />
              <span>{t('files.backToTree')}</span>
            </button>
            <span className="mono-wrap file-viewer__path" data-testid="files-viewer-path">
              {selectedPath}
            </span>
          </div>

          {/* In-file search bar */}
          {fileContent?.status === 'ok' && (
            <div className="file-viewer__search">
              <div className="file-viewer__search-input-wrap">
                <IconSearch size={13} />
                <input
                  type="search"
                  className="field__input file-viewer__search-input"
                  value={fileSearch}
                  onChange={(e) => setFileSearch(e.target.value)}
                  placeholder={t('files.fileSearchPlaceholder')}
                  data-testid="files-in-file-search"
                />
              </div>
              {fileSearch.trim() && (
                <div className="file-viewer__search-nav">
                  <span className="meta-text" data-testid="files-search-count">
                    {matchingLineIndices.length > 0
                      ? t('files.matchesCount', {
                          current: Math.min(fileSearchIdx, matchingLineIndices.length - 1) + 1,
                          total: matchingLineIndices.length,
                        })
                      : t('files.noMatches')}
                  </span>
                  {matchingLineIndices.length > 1 && (
                    <>
                      <button
                        type="button"
                        className="btn btn--xs btn--ghost"
                        onClick={() =>
                          setFileSearchIdx(
                            (prev) =>
                              (prev - 1 + matchingLineIndices.length) % matchingLineIndices.length,
                          )
                        }
                        data-testid="files-search-prev"
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="btn btn--xs btn--ghost"
                        onClick={() =>
                          setFileSearchIdx((prev) => (prev + 1) % matchingLineIndices.length)
                        }
                        data-testid="files-search-next"
                      >
                        ↓
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Line selection & quote-to-chat toolbar */}
          {fileContent?.status === 'ok' && (
            <div className="file-viewer__quote-bar" data-testid="files-quote-bar">
              {mentionPreview ? (
                <>
                  <span className="mono-wrap file-viewer__quote-ref" data-testid="files-selected-ref">
                    {mentionPreview}
                  </span>
                  <div className="file-viewer__quote-actions">
                    <button
                      type="button"
                      className="btn btn--xs btn--ghost"
                      onClick={() => {
                        setAnchorLine(null);
                        setEndLine(null);
                      }}
                    >
                      {t('files.clearSelection')}
                    </button>
                    <button
                      type="button"
                      className="btn btn--xs btn--primary"
                      disabled={!canInsertRef}
                      onClick={handleQuoteSelection}
                      data-testid="files-quote-range-btn"
                    >
                      {t('files.quoteRange', { ref: mentionPreview })}
                    </button>
                  </div>
                </>
              ) : (
                <span className="meta-text">{t('files.selectLineHint')}</span>
              )}
            </div>
          )}

          {fileLoading ? (
            <div className="muted-center">{t('common.loading')}</div>
          ) : fileError ? (
            <div className="notice-box notice-box--danger" role="alert">
              <div>{fileError}</div>
              <button
                type="button"
                className="btn btn--xs btn--ghost"
                onClick={() => void openFile(selectedPath)}
              >
                {t('common.retry')}
              </button>
            </div>
          ) : fileContent?.status === 'binary' ? (
            <div className="notice-box notice-box--info" data-testid="files-binary-notice">
              {t('files.binaryNotice', { size: formatByteSize(fileContent.sizeBytes) })}
            </div>
          ) : fileContent?.status === 'tooLarge' ? (
            <div className="notice-box notice-box--warning" data-testid="files-too-large-notice">
              {t('files.tooLargeNotice', { size: formatByteSize(fileContent.sizeBytes) })}
            </div>
          ) : fileContent?.status === 'ok' ? (
            <>
              {fileContent.truncated && (
                <div className="notice-box notice-box--info">
                  {t('files.truncatedFileNotice', {
                    start: fileContent.startLine ?? 1,
                    end: fileContent.endLine ?? startLineOffset + rawLines.length - 1,
                  })}
                </div>
              )}
              <div
                ref={codeViewerRef}
                className="file-code-lines"
                data-testid="files-code-lines"
              >
                {rawLines.map((lineText, idx) => {
                  const lineNum = startLineOffset + idx;
                  const isSelected =
                    selectionBounds !== null &&
                    lineNum >= selectionBounds.start &&
                    lineNum <= selectionBounds.end;
                  const isSearchActive = activeMatchLineIdx === idx;
                  const runs = highlightedLines?.[idx];
                  return (
                    <div
                      key={lineNum}
                      className={`file-code-line ${isSelected ? 'is-selected' : ''} ${
                        isSearchActive ? 'is-search-active' : ''
                      }`}
                      data-file-line={lineNum}
                      data-selected={isSelected ? 'true' : 'false'}
                      data-testid={`files-line-${lineNum}`}
                      onClick={() => handleSelectLine(lineNum)}
                    >
                      <button
                        type="button"
                        className="file-code-line__ln"
                        aria-label={`Line ${lineNum}`}
                        tabIndex={-1}
                      >
                        {lineNum}
                      </button>
                      <span className="file-code-line__code">
                        {runs && runs.length > 0 ? (
                          runs.map((run, rIdx) =>
                            run.className ? (
                              <span key={rIdx} className={run.className}>
                                {renderSearchMarkedText(run.text, fileSearch)}
                              </span>
                            ) : (
                              <Fragment key={rIdx}>
                                {renderSearchMarkedText(run.text, fileSearch)}
                              </Fragment>
                            ),
                          )
                        ) : (
                          renderSearchMarkedText(lineText || ' ', fileSearch)
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
            </>
          ) : null}
        </div>
      ) : (
        <div className="card file-tree-card" data-testid="files-tree-card">
          <div className="file-tree__toolbar">
            <div className="file-viewer__search-input-wrap">
              <IconSearch size={13} />
              <input
                type="search"
                className="field__input file-viewer__search-input"
                value={treeQuery}
                onChange={(e) => setTreeQuery(e.target.value)}
                placeholder={t('files.searchPlaceholder')}
                data-testid="files-tree-filter"
              />
            </div>
            <label className="checkbox-row file-tree__hidden-toggle">
              <input
                type="checkbox"
                checked={showHidden}
                onChange={(e) => setShowHidden(e.target.checked)}
                data-testid="files-show-hidden-toggle"
              />
              <span>{t('files.showHidden')}</span>
            </label>
            <button
              type="button"
              className="btn btn--xs btn--ghost"
              onClick={() => void loadDirectory('')}
              aria-label={t('common.refresh')}
              data-testid="files-refresh-btn"
            >
              <IconRefresh size={13} />
            </button>
          </div>

          {rootEntry?.loading && !rootEntry.listing ? (
            <div className="muted-center">{t('common.loading')}</div>
          ) : rootEntry?.error ? (
            <div className="notice-box notice-box--danger" role="alert">
              <div>{rootEntry.error}</div>
              <button
                type="button"
                className="btn btn--xs btn--ghost"
                onClick={() => void loadDirectory('')}
              >
                {t('common.retry')}
              </button>
            </div>
          ) : !rootEntry?.listing || rootEntry.listing.entries.length === 0 ? (
            <div className="card--muted">{t('files.empty')}</div>
          ) : (
            <>
              {rootEntry.listing.truncated && (
                <div className="meta-text file-tree__truncated">
                  {t('files.truncatedNotice', { count: rootEntry.listing.entries.length })}
                </div>
              )}
              <div className="file-tree__list" data-testid="files-tree-list">
                {renderTreeEntries(rootEntry.listing.entries, 0)}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
