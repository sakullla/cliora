import { memo, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpDiffChange } from '../../../types/acp';
import { useViewMemory } from './acpRenderCache';
import { fileChipParts, insideDirectory } from './acpView';
import {
  filterChangedFiles,
  summarizeChangedFiles,
  type ChangedFileEntry,
} from './changedFilesModel';
import styles from './acp.module.css';
import inspectorStyles from './AcpInspector.module.css';

/** Changed files shown inline as preview chips before folding into the filterable file panel (R5). */
export const CHANGED_FILES_PREVIEW = 6;
/** Rows rendered per increment inside the expanded changed-files panel. */
export const CHANGED_FILES_PAGE = 40;

function changeBadgeKey(change: AcpDiffChange): string {
  switch (change) {
    case 'add': return 'sessions.acpDiffChangeAdd';
    case 'delete': return 'sessions.acpDiffChangeDelete';
    case 'rename': return 'sessions.acpDiffChangeRename';
    case 'copy': return 'sessions.acpDiffChangeCopy';
    case 'binary': return 'sessions.acpDiffChangeBinary';
    case 'patch': return 'sessions.acpDiffChangePatch';
    default: return 'sessions.acpDiffChangeModify';
  }
}

/**
 * Independent changed-files strip decoupled from step-kind filters (R5).
 * Displays a compact summary bar with up to 6 inline file chips; turns touching
 * more than 6 files expand into a searchable, paginated (40/page) file list.
 * Clicking any file opens the built-in Diff preview drawer focused on that file.
 */
export const AcpChangedFilesStrip = memo(function AcpChangedFilesStrip({
  segmentId,
  files,
  directory,
  onOpenDiff,
  onLocateStep,
  onOpenPath,
}: {
  segmentId: string;
  files: readonly ChangedFileEntry[];
  directory?: string;
  onOpenDiff?: (files: readonly ChangedFileEntry[], activePath: string, segmentId?: string) => void;
  onLocateStep?: (stepId: string) => void;
  onOpenPath?: (target: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const panelId = useId();
  const [listOpen, setListOpen] = useViewMemory(`files:${segmentId}`, false);
  const [filter, setFilter] = useState('');
  const [limit, setLimit] = useState(CHANGED_FILES_PAGE);
  const [openError, setOpenError] = useState('');

  const totals = useMemo(() => summarizeChangedFiles(files), [files]);
  const hasMany = files.length > CHANGED_FILES_PREVIEW;
  const preview = hasMany ? files.slice(0, CHANGED_FILES_PREVIEW) : files;

  const filtered = useMemo(() => {
    if (!hasMany || !listOpen) return [];
    return filterChangedFiles(files, filter, directory);
  }, [hasMany, listOpen, files, filter, directory]);

  if (!files.length) return null;

  const shown = filtered.slice(0, limit);
  const remaining = filtered.length - shown.length;

  function openPreview(entry: ChangedFileEntry, button?: HTMLButtonElement) {
    setOpenError('');
    if (onOpenDiff) {
      onOpenDiff(files, entry.path, segmentId);
    } else if (onLocateStep) {
      onLocateStep(entry.lastStepId || entry.stepId);
    }
    button?.blur();
  }

  function openExternal(entry: ChangedFileEntry) {
    if (!onOpenPath) return;
    setOpenError('');
    if (!directory || !insideDirectory(directory, entry.path)) {
      setOpenError(t('sessions.acpDiffDrawerOpenMissing'));
      return;
    }
    void onOpenPath(entry.path).catch((value) => {
      const reason = String((value as { message?: string })?.message ?? value ?? '');
      setOpenError(t('sessions.acpDiffDrawerOpenFailed', { path: entry.path, reason }));
    });
  }

  return <div
    className={`${styles.changedFilesStrip} ${inspectorStyles.inlineFilesStripRefined}`}
    data-acp-changed-files={segmentId}
    role="region"
    aria-label={t('sessions.acpChangedFilesTitle')}
  >
    <div className={styles.changedFilesHead}>
      <span className={styles.changedFilesLabel}>
        <Icon name="file" size={11} />
        <span>{t('sessions.acpChangedFilesSummary', { count: totals.files })}</span>
      </span>
      {files.length > 1 && (totals.added > 0 || totals.removed > 0) && <span className={styles.changedFilesStats}>
        {totals.added > 0 && <span className={styles.changedFilesAdded}>{t('sessions.acpDiffAdded', { count: totals.added })}</span>}
        {totals.removed > 0 && <span className={styles.changedFilesRemoved}>{t('sessions.acpDiffRemoved', { count: totals.removed })}</span>}
      </span>}
      <div className={styles.changedFilesChips}>
        {preview.map((entry) => {
          const { name, folder } = fileChipParts(directory ?? '', entry.path);
          return <button
            key={entry.path}
            type="button"
            className={`${styles.changedFileChip} ${inspectorStyles.inlineFileChipRefined}`}
            data-acp-changed-file={entry.path}
            data-acp-process-file={entry.path}
            data-change={entry.change}
            title={t('sessions.acpChangedFilesOpenDiff', { path: entry.path })}
            onClick={(event) => openPreview(entry, event.currentTarget)}
          >
            <span className={styles.changedFileDot} data-change={entry.change} aria-hidden="true" />
            <span className={styles.changedFileName}>{name}</span>
            {folder && <span className={styles.changedFileFolder}>{folder}</span>}
            {entry.change !== 'modify' && <span className={styles.changedFileBadge} data-change={entry.change}>{t(changeBadgeKey(entry.change))}</span>}
            {(entry.added > 0 || entry.removed > 0) && <span className={styles.changedFileDelta}>
              {entry.added > 0 && <span className={styles.changedFilesAdded}>{t('sessions.acpDiffAdded', { count: entry.added })}</span>}
              {entry.removed > 0 && <span className={styles.changedFilesRemoved}>{t('sessions.acpDiffRemoved', { count: entry.removed })}</span>}
            </span>}
            {onOpenDiff && <Icon name="chevronRight" size={10} className={styles.changedFileOpenIcon} />}
          </button>;
        })}
        {hasMany && <button
          type="button"
          className={styles.changedFilesMoreToggle}
          data-acp-process-files-toggle=""
          data-acp-changed-files-toggle=""
          aria-expanded={listOpen}
          aria-controls={panelId}
          onClick={() => setListOpen(!listOpen)}
        >
          <Icon name={listOpen ? 'chevronDown' : 'folder'} size={11} />
          {listOpen
            ? t('sessions.acpProcessFilesHide')
            : t('sessions.acpProcessFilesAll', { count: files.length })}
        </button>}
        {onOpenDiff && files.length > 1 && <button
          type="button"
          className={styles.changedFilesReviewBtn}
          data-acp-changed-files-review=""
          onClick={(event) => openPreview(files[0], event.currentTarget)}
        >
          <span>{t('sessions.acpChangedFilesReviewAll')}</span>
          <Icon name="chevronRight" size={10} />
        </button>}
      </div>
    </div>

    {hasMany && listOpen && <div id={panelId} className={styles.processFilesPanel} data-acp-process-files-panel="" data-acp-changed-files-panel="">
      <div className={styles.processFilesHead}>
        <div className={styles.processFilesFilterBox}>
          <Icon name="search" size={12} />
          <input
            type="search"
            className={styles.processFilesFilter}
            data-acp-process-files-filter=""
            value={filter}
            aria-label={t('sessions.acpProcessFilesFilter', { count: files.length })}
            placeholder={t('sessions.acpProcessFilesFilter', { count: files.length })}
            onChange={(event) => {
              setFilter(event.target.value);
              setLimit(CHANGED_FILES_PAGE);
            }}
          />
          {filter && <button
            type="button"
            className={styles.processFilesClear}
            aria-label={t('sessions.acpProcessFilesFilterClear')}
            onClick={() => {
              setFilter('');
              setLimit(CHANGED_FILES_PAGE);
            }}
          >
            <Icon name="close" size={11} />
          </button>}
        </div>
        <span className={styles.processFilesCount}>
          {filter.trim()
            ? t('sessions.acpProcessFilesFilteredCount', { matched: filtered.length, total: files.length })
            : t('sessions.acpProcessFilesCount', { total: files.length })}
        </span>
      </div>
      {shown.length > 0
        ? <div className={styles.processFilesList} role="list">
            {shown.map((entry) => {
              const { name, folder } = fileChipParts(directory ?? '', entry.path);
              const canExternal = !!onOpenPath && !!directory && insideDirectory(directory, entry.path);
              return <div key={entry.path} className={styles.processFileRow} role="listitem">
                <button
                  type="button"
                  className={styles.processFileMain}
                  data-acp-process-file-row={entry.path}
                  data-acp-changed-file-row={entry.path}
                  title={t('sessions.acpChangedFilesOpenDiff', { path: entry.path })}
                  onClick={(event) => openPreview(entry, event.currentTarget)}
                >
                  <span className={styles.changedFileDot} data-change={entry.change} aria-hidden="true" />
                  <span className={styles.processJumpName}>{name}</span>
                  {folder && <span className={styles.processJumpPath}>{folder}</span>}
                  {entry.change !== 'modify' && <span className={styles.changedFileBadge} data-change={entry.change}>{t(changeBadgeKey(entry.change))}</span>}
                  {(entry.added > 0 || entry.removed > 0) && <span className={styles.changedFileRowDelta}>
                    {entry.added > 0 && <span className={styles.changedFilesAdded}>{t('sessions.acpDiffAdded', { count: entry.added })}</span>}
                    {entry.removed > 0 && <span className={styles.changedFilesRemoved}>{t('sessions.acpDiffRemoved', { count: entry.removed })}</span>}
                  </span>}
                  {entry.count > 1 && <span className={styles.processFileHits}>×{entry.count}</span>}
                </button>
                <div className={styles.changedFileRowActions}>
                  {onLocateStep && <button
                    type="button"
                    className={styles.processFileLocate}
                    data-acp-process-file-locate={entry.path}
                    aria-label={t('sessions.acpProcessFileLocate')}
                    title={t('sessions.acpProcessFileLocate')}
                    onClick={() => onLocateStep(entry.lastStepId || entry.stepId)}
                  >
                    <Icon name="arrowDown" size={11} />
                  </button>}
                  {canExternal && <button
                    type="button"
                    className={styles.processFileLocate}
                    data-acp-file-open-external={entry.path}
                    aria-label={t('sessions.acpDiffDrawerOpenExternal')}
                    title={t('sessions.acpDiffDrawerOpenExternal')}
                    onClick={() => openExternal(entry)}
                  >
                    <Icon name="arrowUpRight" size={11} />
                  </button>}
                </div>
              </div>;
            })}
            {remaining > 0 && <button
              type="button"
              className={styles.processFilesMore}
              data-acp-process-files-more=""
              onClick={() => setLimit((current) => current + CHANGED_FILES_PAGE)}
            >
              {t('sessions.acpProcessFilesMore', { page: Math.min(CHANGED_FILES_PAGE, remaining), count: remaining })}
            </button>}
          </div>
        : <p className={styles.processFilesEmpty}>{t('sessions.acpProcessFilesEmpty')}</p>}
    </div>}

    {openError && <p className={styles.error} role="alert" data-acp-changed-files-error="">{openError}</p>}
  </div>;
});
