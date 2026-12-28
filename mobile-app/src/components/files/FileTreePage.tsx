import { useCallback, useEffect, useRef, useState } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { remoteRpc } from '../../lib/mobileClient';
import type { CapabilitySet } from '../../models/companionModels';
import {
  classifyWorkspaceFilesError,
  fileBasename,
  formatFileMention,
  formatFileSize,
  workspaceBreadcrumbs,
  type WorkspaceFileErrorKind,
} from '../../models/workspaceFilesModel';
import type { WorkspaceTreeEntry, WorkspaceTreeListing } from '../../types/companion';
import { copyTextToClipboard } from '../clipboard';
import { IconFolder, IconX } from '../Icons';
import { Button, ListGroup, MoreMenu, Page, PageHeader, type MenuAction } from '../ui';
import styles from './Files.module.css';

type FileTreePageProps = {
  sessionId: string;
  hostId: string | null;
  projectLabel: string;
  currentPath: string;
  showHidden: boolean;
  searchQuery: string;
  refreshToken: number;
  capabilities: CapabilitySet;
  onChangePath: (path: string) => void;
  onToggleHidden: () => void;
  onChangeSearch: (query: string) => void;
  onRefresh: () => void;
  onOpenFile: (path: string) => void;
  onInsertMention?: (mention: string) => void;
  onBack: () => void;
  onToast: (message: string) => void;
};

export function FileTreePage({
  sessionId,
  hostId,
  projectLabel,
  currentPath,
  showHidden,
  searchQuery,
  refreshToken,
  capabilities,
  onChangePath,
  onToggleHidden,
  onChangeSearch,
  onRefresh,
  onOpenFile,
  onInsertMention,
  onBack,
  onToast,
}: FileTreePageProps) {
  const { t } = useMobileI18n();
  const trimmedSearch = searchQuery.trim();
  const [debouncedQuery, setDebouncedQuery] = useState(trimmedSearch);
  const effectiveQuery = trimmedSearch ? debouncedQuery : '';
  const [listing, setListing] = useState<WorkspaceTreeListing | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorKind, setErrorKind] = useState<WorkspaceFileErrorKind | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    if (!trimmedSearch) {
      setDebouncedQuery('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmedSearch), 200);
    return () => window.clearTimeout(timer);
  }, [trimmedSearch]);

  const loadTree = useCallback(async () => {
    const id = ++seqRef.current;
    if (!capabilities.isConnected) {
      setLoading(false);
      setErrorKind('offline');
      return;
    }
    setLoading(true);
    setErrorKind(null);
    try {
      const tree = await remoteRpc.workspaceListTree(sessionId, {
        relativePath: currentPath || null,
        showHidden,
        query: effectiveQuery || null,
        hostId,
      });
      if (seqRef.current !== id) return;
      setListing(tree);
      setErrorKind(null);
    } catch (failure) {
      if (seqRef.current !== id) return;
      setErrorKind(classifyWorkspaceFilesError(failure));
    } finally {
      if (seqRef.current === id) setLoading(false);
    }
  }, [capabilities.isConnected, currentPath, effectiveQuery, hostId, sessionId, showHidden]);

  useEffect(() => {
    void loadTree();
  }, [loadTree, refreshToken]);

  const crumbs = workspaceBreadcrumbs(currentPath);
  const pageTitle = currentPath ? fileBasename(currentPath) : t('files.title');
  const canMention = !capabilities.isReadOnly && Boolean(onInsertMention);

  const copyPath = async (path: string) => {
    const ok = await copyTextToClipboard(path);
    onToast(ok ? t('common.copied') : t('common.copyFailed'));
  };

  const rowMenuActions = (entry: WorkspaceTreeEntry): MenuAction[] => {
    const actions: MenuAction[] = [];
    if (canMention && onInsertMention) {
      actions.push({
        id: 'mention',
        label: t('files.insertMention'),
        onSelect: () => {
          const mention = formatFileMention(entry.path);
          if (mention) onInsertMention(mention);
        },
      });
    }
    actions.push({
      id: 'copy-path',
      label: t('files.copyPath'),
      onSelect: () => void copyPath(entry.path),
    });
    return actions;
  };

  const retryable = errorKind === 'offline' || errorKind === 'unknown' || errorKind === 'not_found';
  const entries = listing?.entries ?? [];

  return (
    <Page
      testId="workspace-files-tree"
      header={(
        <PageHeader
          title={pageTitle}
          onBack={onBack}
          backTestId="files-back-btn"
          titleTestId="files-title"
          actions={(
            <MoreMenu
              testId="files-more"
              groups={[{
                actions: [
                  {
                    id: 'hidden',
                    label: showHidden ? t('files.hideHidden') : t('files.showHidden'),
                    onSelect: onToggleHidden,
                  },
                  {
                    id: 'refresh',
                    label: t('common.refresh'),
                    onSelect: onRefresh,
                  },
                ],
              }]}
            />
          )}
        />
      )}
    >
      <div className={styles.searchRow}>
        <div className={styles.searchWrap}>
          <input
            type="search"
            className={styles.searchInput}
            value={searchQuery}
            onChange={(event) => onChangeSearch(event.target.value)}
            placeholder={t('files.searchPlaceholder')}
            aria-label={t('files.searchPlaceholder')}
            data-testid="files-search-input"
          />
          {searchQuery && (
            <button
              type="button"
              className={styles.clearBtn}
              onClick={() => onChangeSearch('')}
              aria-label={t('files.clearSearch')}
              data-testid="files-search-clear-btn"
            >
              <IconX size={16} />
            </button>
          )}
        </div>
      </div>

      {crumbs.length > 0 && (
        <nav className={styles.breadcrumbs} aria-label={t('files.title')} data-swipe-back-ignore="true" data-testid="files-breadcrumbs">
          <button
            type="button"
            className={styles.crumb}
            onClick={() => onChangePath('')}
            data-testid="files-crumb-root"
          >
            {projectLabel || t('files.root')}
          </button>
          {crumbs.map((crumb, index) => (
            <span key={crumb.path} className={styles.entryRow}>
              <span className={styles.crumbSep} aria-hidden="true">/</span>
              <button
                type="button"
                className={`${styles.crumb} ${index === crumbs.length - 1 ? styles.crumbCurrent : ''}`}
                onClick={() => onChangePath(crumb.path)}
                data-testid={`files-crumb-${index}`}
              >
                {crumb.label}
              </button>
            </span>
          ))}
        </nav>
      )}

      {errorKind ? (
        <div className={styles.state} data-testid="files-tree-error">
          <div className={styles.stateTitle}>{t('files.loadFailed')}</div>
          <p className={styles.stateDetail}>{t(`files.error.${errorKind}`)}</p>
          {retryable && (
            <div className={styles.stateAction}>
              <Button onClick={() => void loadTree()} data-testid="files-tree-retry-btn">
                {t('common.retry')}
              </Button>
            </div>
          )}
        </div>
      ) : loading && !listing ? (
        <div className={styles.state}>
          <div className={styles.stateTitle}>{t('common.loading')}</div>
        </div>
      ) : entries.length === 0 ? (
        <div className={styles.state} data-testid="files-tree-empty">
          <div className={styles.stateTitle}>
            {effectiveQuery ? t('files.searchEmpty') : t('files.emptyDir')}
          </div>
        </div>
      ) : (
        <>
          {listing?.truncated && (
            <div className={styles.notice} data-testid="files-tree-truncated">
              {t('files.treeTruncated')}
            </div>
          )}
          <ListGroup testId="files-tree-list">
            {entries.map((entry) => {
              const isDir = entry.kind === 'dir';
              const showPathNote = Boolean(effectiveQuery) && entry.path !== entry.name;
              const sizeText = !isDir ? formatFileSize(entry.sizeBytes) : t('files.dirLabel');
              return (
                <div key={entry.path} className={styles.entryRow} data-testid={`files-entry-${entry.path}`}>
                  <button
                    type="button"
                    className={styles.entryMain}
                    onClick={() => {
                      if (isDir) {
                        onChangePath(entry.path);
                      } else {
                        onOpenFile(entry.path);
                      }
                    }}
                  >
                    {isDir && (
                      <span className={styles.entryIcon}>
                        <IconFolder size={18} />
                      </span>
                    )}
                    <span className={styles.entryText}>
                      <span className={styles.entryName}>{entry.name}</span>
                      {showPathNote && <span className={styles.entryNote}>{entry.path}</span>}
                    </span>
                    {sizeText && <span className={styles.entryEnd}>{sizeText}</span>}
                  </button>
                  {!isDir && (
                    <MoreMenu
                      label={t('files.rowActions')}
                      testId={`files-row-menu-${entry.path}`}
                      groups={[{ actions: rowMenuActions(entry) }]}
                    />
                  )}
                </div>
              );
            })}
          </ListGroup>
        </>
      )}
    </Page>
  );
}
