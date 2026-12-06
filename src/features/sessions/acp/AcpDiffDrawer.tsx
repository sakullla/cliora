import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpDiffChange } from '../../../types/acp';
import { AcpCopyButton } from './AcpCopyButton';
import { AcpDiff } from './AcpDiff';
import { displayPath, fileChipParts, insideDirectory } from './acpView';
import { filterChangedFiles, type ChangedFileEntry } from './changedFilesModel';
import styles from './acp.module.css';
import inspectorStyles from './AcpInspector.module.css';

/** Show file filter box in the drawer when more than this many files changed (R5). */
const DRAWER_FILTER_THRESHOLD = 12;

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

function diffNoticeKey(change: AcpDiffChange): string {
  switch (change) {
    case 'delete': return 'sessions.acpDiffDelete';
    case 'rename': return 'sessions.acpDiffRename';
    case 'copy': return 'sessions.acpDiffCopy';
    case 'binary': return 'sessions.acpDiffBinary';
    case 'patch': return 'sessions.acpDiffPartial';
    default: return '';
  }
}

export type AcpDiffDrawerProps = {
  open: boolean;
  files: readonly ChangedFileEntry[];
  activePath: string | null;
  directory?: string;
  /** 'auto' docks side-by-side on >= 1040px and overlays below; 'overlay' always overlays. */
  mode?: 'auto' | 'overlay';
  /** Embedded inside AcpInspector without a duplicate outer frame, border, or resizer. */
  embedded?: boolean;
  /** Optional "Back to Overview" action shown in the header when embedded inside AcpInspector. */
  onBackToOverview?: () => void;
  /** Optional scope switch between current turn files and all files changed across the conversation. */
  scope?: 'turn' | 'all';
  allFilesCount?: number;
  onToggleScope?: () => void;
  onSelectPath: (path: string) => void;
  onClose: () => void;
  onLocateStep?: (stepId: string) => void;
  onOpenPath?: (target: string) => Promise<void>;
  /** Launches Twiglane review for this session's worktree (local or remote SSH). */
  onOpenTwiglane?: () => Promise<void>;
};

/**
 * Built-in Diff preview drawer (R5). Clicking any changed file opens this drawer
 * focused on that file, supporting multi-file switching (↑/↓, Esc, filter when > 12 files),
 * Myers diffs via AcpDiff, step locate, Twiglane handoff, and explicit error reporting.
 */
export const AcpDiffDrawer = memo(function AcpDiffDrawer({
  open,
  files,
  activePath,
  directory,
  mode = 'auto',
  embedded = false,
  onBackToOverview,
  scope,
  allFilesCount = 0,
  onToggleScope,
  onSelectPath,
  onClose,
  onLocateStep,
  onOpenPath,
  onOpenTwiglane,
}: AcpDiffDrawerProps) {
  const { t } = useTranslation();
  const drawerRef = useRef<HTMLElement | null>(null);
  const fileListRef = useRef<HTMLDivElement | null>(null);
  const listId = useId();
  const [filter, setFilter] = useState('');
  const [openError, setOpenError] = useState('');
  const [opening, setOpening] = useState(false);
  const [openingTwiglane, setOpeningTwiglane] = useState(false);
  const [customWidth, setCustomWidth] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);

  const filtered = useMemo(
    () => (files.length > DRAWER_FILTER_THRESHOLD ? filterChangedFiles(files, filter, directory) : [...files]),
    [files, filter, directory],
  );

  const activeEntry = useMemo(() => {
    if (!files.length) return null;
    if (activePath) {
      const exact = files.find((entry) => entry.path === activePath);
      if (exact) return exact;
    }
    return filtered[0] ?? files[0] ?? null;
  }, [files, filtered, activePath]);

  const activeIndex = activeEntry ? filtered.findIndex((entry) => entry.path === activeEntry.path) : -1;

  useEffect(() => {
    setOpenError('');
  }, [activeEntry?.path, open]);

  useEffect(() => {
    if (!open || !activeEntry) return;
    const item = fileListRef.current?.querySelector<HTMLElement>('[data-selected="true"]');
    item?.scrollIntoView({ block: 'nearest' });
  }, [open, activeEntry?.path]);

  useEffect(() => {
    if (!open) {
      setFilter('');
      setOpenError('');
      return;
    }
    drawerRef.current?.focus({ preventScroll: true });
  }, [open]);

  function startResize(event: React.PointerEvent<HTMLDivElement>) {
    if (embedded || mode === 'overlay') return;
    const drawer = drawerRef.current;
    const parent = drawer?.parentElement;
    if (!drawer || !parent || parent.clientWidth < 1040) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = drawer.getBoundingClientRect().width;
    const maxW = Math.max(360, Math.round(parent.clientWidth * 0.72));
    setResizing(true);
    const onMove = (moveEvent: PointerEvent) => {
      const next = Math.max(320, Math.min(maxW, Math.round(startWidth + (startX - moveEvent.clientX))));
      setCustomWidth(next);
    };
    const onUp = () => {
      setResizing(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  if (!open || !activeEntry) return null;

  const shownPath = displayPath(directory, activeEntry.path);
  const { name: activeName, folder: activeFolder } = fileChipParts(directory ?? '', activeEntry.path);
  const hasMultiple = files.length > 1;
  const canStepPrev = filtered.length > 1 && activeIndex > 0;
  const canStepNext = filtered.length > 1 && activeIndex >= 0 && activeIndex < filtered.length - 1;
  // The narrow Inspector swaps the sidebar for a pill strip; both are tab patterns.
  const hasFileStrip = embedded && hasMultiple;
  const optionId = (index: number) => `${listId}-option-${index}`;
  const pillId = (index: number) => `${listId}-pill-${index}`;
  const contentPanelId = `${listId}-content`;
  const activeOptionId = activeIndex >= 0 ? optionId(activeIndex) : undefined;

  function stepFile(delta: -1 | 1) {
    if (!filtered.length) return;
    const base = activeIndex >= 0 ? activeIndex : 0;
    const nextIndex = Math.max(0, Math.min(filtered.length - 1, base + delta));
    const next = filtered[nextIndex];
    if (next && next.path !== activeEntry?.path) onSelectPath(next.path);
  }

  /** The file list owns the keyboard: the arrows move the active file. */
  function handleListKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown' && event.key !== 'Home' && event.key !== 'End') return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (!filtered.length) return;
    event.preventDefault();
    event.stopPropagation();
    const last = filtered.length - 1;
    const base = activeIndex >= 0 ? activeIndex : 0;
    const nextIndex = event.key === 'ArrowUp'
      ? Math.max(0, base - 1)
      : event.key === 'ArrowDown'
        ? Math.min(last, base + 1)
        : event.key === 'Home' ? 0 : last;
    const next = filtered[nextIndex];
    if (next && next.path !== activeEntry?.path) onSelectPath(next.path);
  }

  /** The pill strip is one tablist: the arrow keys move between the files. */
  function handlePillKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (!filtered.length) return;
    event.preventDefault();
    event.stopPropagation();
    const last = filtered.length - 1;
    const base = activeIndex >= 0 ? activeIndex : 0;
    const nextIndex = event.key === 'ArrowLeft' ? Math.max(0, base - 1) : Math.min(last, base + 1);
    const next = filtered[nextIndex];
    if (next && next.path !== activeEntry?.path) onSelectPath(next.path);
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (embedded && onBackToOverview) onBackToOverview();
      else onClose();
      return;
    }
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !event.ctrlKey && !event.metaKey) {
      const target = event.target as HTMLElement | null;
      const inInput = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.tagName === 'SELECT';
      const inDiffContent = !!target?.closest('[data-acp-diff-content]');
      if (!event.altKey && (inInput || inDiffContent)) return;
      if (filtered.length > 1) {
        event.preventDefault();
        stepFile(event.key === 'ArrowUp' ? -1 : 1);
      }
    }
  }

  function handleExternalOpen(entry: ChangedFileEntry) {
    if (!onOpenPath || opening) return;
    setOpenError('');
    const rel = displayPath(directory, entry.path);
    if (!directory || !insideDirectory(directory, entry.path)) {
      setOpenError(t('sessions.acpDiffDrawerOpenMissing'));
      return;
    }
    setOpening(true);
    void onOpenPath(entry.path)
      .catch((value) => {
        const reason = String((value as { message?: string })?.message ?? value ?? '');
        setOpenError(`${t('sessions.acpDiffDrawerOpenFailed', { path: rel, reason })} ${t('sessions.acpDiffDrawerOpenMissing')}`);
      })
      .finally(() => setOpening(false));
  }

  function handleOpenTwiglane() {
    if (!onOpenTwiglane || openingTwiglane) return;
    setOpenError('');
    setOpeningTwiglane(true);
    void onOpenTwiglane()
      .catch((value) => {
        setOpenError(String((value as { message?: string })?.message ?? value ?? ''));
      })
      .finally(() => setOpeningTwiglane(false));
  }

  return <aside
    ref={drawerRef}
    className={embedded ? inspectorStyles.diffDrawerEmbedded : `${styles.diffDrawer} ${inspectorStyles.diffDrawerShell}`}
    style={!embedded && mode !== 'overlay' && customWidth != null ? { width: customWidth } : undefined}
    data-acp-diff-drawer=""
    data-mode={embedded ? 'embedded' : mode}
    data-embedded={embedded || undefined}
    data-resizing={resizing || undefined}
    role="region"
    aria-label={t('sessions.acpDiffDrawerTitle')}
    tabIndex={-1}
    onKeyDown={handleKeyDown}
  >
    {!embedded && mode !== 'overlay' && <div
      className={styles.diffDrawerResizer}
      data-acp-diff-drawer-resizer=""
      role="separator"
      aria-orientation="vertical"
      aria-label={t('sessions.acpDiffDrawerResize')}
      title={t('sessions.acpDiffDrawerResize')}
      onPointerDown={startResize}
      onDoubleClick={() => setCustomWidth(null)}
    />}
    <div className={`${styles.diffDrawerHead} ${inspectorStyles.diffHeadRefined}`}>
      <div className={styles.diffDrawerHeading}>
        {onBackToOverview && <button
          type="button"
          className={inspectorStyles.diffBackBtn}
          data-acp-inspector-back=""
          aria-label={t('sessions.acpInspectorBackOverview', '返回概览')}
          title={t('sessions.acpInspectorBackOverviewHint', '返回控制台概览（Esc）')}
          onClick={onBackToOverview}
        >
          <Icon name="arrowLeft" size={12} />
          <span>{t('sessions.acpInspectorBackOverview', '返回概览')}</span>
        </button>}
        <Icon name="file" size={14} className={styles.diffDrawerGlyph} />
        <div className={styles.diffDrawerPathGroup} title={activeEntry.path}>
          <strong className={styles.diffDrawerName}>{activeName}</strong>
          {activeFolder && <span className={styles.diffDrawerFolder}>{activeFolder}</span>}
        </div>
        <AcpCopyButton text={shownPath} label={t('sessions.acpDiffDrawerCopyPath')} className={styles.diffDrawerCopyPath} />
        <span className={styles.changedFileBadge} data-change={activeEntry.change}>{t(changeBadgeKey(activeEntry.change))}</span>
        {(activeEntry.added > 0 || activeEntry.removed > 0) && <span className={styles.changedFilesStats}>
          {activeEntry.added > 0 && <span className={styles.changedFilesAdded}>{t('sessions.acpDiffAdded', { count: activeEntry.added })}</span>}
          {activeEntry.removed > 0 && <span className={styles.changedFilesRemoved}>{t('sessions.acpDiffRemoved', { count: activeEntry.removed })}</span>}
        </span>}
      </div>
      <div className={styles.diffDrawerActions}>
        {onToggleScope && scope && allFilesCount > 0 && <button
          type="button"
          className={styles.diffDrawerActionBtn}
          data-acp-diff-drawer-scope={scope}
          onClick={onToggleScope}
        >
          <span>{scope === 'all' ? t('sessions.acpDiffDrawerScopeAll', { count: allFilesCount }) : t('sessions.acpDiffDrawerScopeTurn')}</span>
        </button>}
        {hasMultiple && <div className={styles.diffDrawerStepper}>
          <button
            type="button"
            className={styles.iconAction}
            data-acp-diff-drawer-prev=""
            disabled={!canStepPrev}
            aria-label={t('sessions.acpDiffDrawerPrev')}
            title={t('sessions.acpDiffDrawerPrev')}
            onClick={() => stepFile(-1)}
          >
            <Icon name="arrowUp" size={12} />
          </button>
          {activeIndex >= 0 && <span className={styles.diffDrawerCounter} data-acp-diff-drawer-counter="">
            {t('sessions.acpDiffDrawerIndex', { current: activeIndex + 1, total: filtered.length })}
          </span>}
          <button
            type="button"
            className={styles.iconAction}
            data-acp-diff-drawer-next=""
            disabled={!canStepNext}
            aria-label={t('sessions.acpDiffDrawerNext')}
            title={t('sessions.acpDiffDrawerNext')}
            onClick={() => stepFile(1)}
          >
            <Icon name="arrowDown" size={12} />
          </button>
        </div>}
        {onOpenTwiglane && <button
          type="button"
          className={`${styles.diffDrawerActionBtn} ${styles.diffDrawerTwiglaneBtn}`}
          data-acp-diff-drawer-twiglane=""
          disabled={openingTwiglane}
          aria-label={t('sessions.acpDiffDrawerTwiglane')}
          title={t('sessions.reviewHint')}
          onClick={handleOpenTwiglane}
        >
          <Icon name="branch" size={12} />
          <span>{openingTwiglane ? t('sessions.acpDiffDrawerTwiglaneOpening') : t('sessions.acpDiffDrawerTwiglane')}</span>
        </button>}
        {onLocateStep && <button
          type="button"
          className={styles.diffDrawerActionBtn}
          data-acp-diff-drawer-locate=""
          aria-label={t('sessions.acpDiffDrawerLocate')}
          title={t('sessions.acpDiffDrawerLocate')}
          onClick={() => onLocateStep(activeEntry.lastStepId || activeEntry.stepId)}
        >
          <Icon name="arrowDown" size={12} />
          <span>{t('sessions.acpDiffDrawerLocate')}</span>
        </button>}
        {onOpenPath && <button
          type="button"
          className={styles.diffDrawerActionBtn}
          data-acp-diff-drawer-open-external=""
          disabled={opening}
          aria-label={t('sessions.acpDiffDrawerOpenExternal')}
          title={t('sessions.acpDiffDrawerOpenExternal')}
          onClick={() => handleExternalOpen(activeEntry)}
        >
          <Icon name="arrowUpRight" size={12} />
          <span>{t('sessions.acpDiffDrawerOpenExternal')}</span>
        </button>}
        <button
          type="button"
          className={styles.iconAction}
          data-acp-diff-drawer-close=""
          aria-label={t('sessions.acpDiffDrawerClose')}
          title={t('sessions.acpDiffDrawerClose')}
          onClick={onClose}
        >
          <Icon name="close" size={13} />
        </button>
      </div>
    </div>

    {openError && <div className={styles.diffDrawerError} role="alert" data-acp-diff-drawer-error="">
      <Icon name="alert" size={13} />
      <span>{openError}</span>
    </div>}

    {hasFileStrip && <div className={inspectorStyles.diffStripWrap} data-acp-diff-strip-wrap="">
      {files.length > DRAWER_FILTER_THRESHOLD && <div className={inspectorStyles.diffStripFilterWrap}>
        <div className={styles.processFilesFilterBox}>
          <Icon name="search" size={12} />
          <input
            type="search"
            className={styles.processFilesFilter}
            data-acp-diff-strip-filter=""
            value={filter}
            aria-label={t('sessions.acpDiffDrawerFilter')}
            placeholder={t('sessions.acpDiffDrawerFilter')}
            onChange={(event) => setFilter(event.target.value)}
          />
          {filter && <button
            type="button"
            className={styles.processFilesClear}
            aria-label={t('sessions.acpProcessFilesFilterClear')}
            onClick={() => setFilter('')}
          >
            <Icon name="close" size={11} />
          </button>}
        </div>
      </div>}
      <div
        className={inspectorStyles.diffFileStrip}
        data-acp-diff-file-strip=""
        role="tablist"
        aria-label={t('sessions.acpDiffDrawerFiles')}
        onKeyDown={handlePillKeyDown}
      >
        {filtered.length > 0 ? filtered.map((entry, index) => {
          const { name } = fileChipParts(directory ?? '', entry.path);
          const selected = entry.path === activeEntry.path;
          return <button
            key={entry.path}
            type="button"
            role="tab"
            id={pillId(index)}
            aria-controls={contentPanelId}
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            className={inspectorStyles.diffFilePill}
            data-selected={selected || undefined}
            title={entry.path}
            onClick={() => onSelectPath(entry.path)}
          >
            <span className={styles.diffDrawerChangeDot} data-change={entry.change} aria-hidden="true" />
            <span className={styles.srOnly}>{t(changeBadgeKey(entry.change))}</span>
            <span className={inspectorStyles.diffFilePillName}>{name}</span>
          </button>;
        }) : <span className={inspectorStyles.diffStripEmpty}>{t('sessions.acpProcessFilesEmpty')}</span>}
      </div>
    </div>}

    <div className={styles.diffDrawerBody} data-has-sidebar={hasMultiple || undefined}>
      {hasMultiple && <div className={`${styles.diffDrawerSidebar} ${inspectorStyles.diffSidebarRefined}`} role="navigation" aria-label={t('sessions.acpDiffDrawerFiles')}>
        {files.length > DRAWER_FILTER_THRESHOLD && <div className={styles.diffDrawerFilterWrap}>
          <div className={styles.processFilesFilterBox}>
            <Icon name="search" size={12} />
            <input
              type="search"
              className={styles.processFilesFilter}
              data-acp-diff-drawer-filter=""
              value={filter}
              aria-label={t('sessions.acpDiffDrawerFilter')}
              placeholder={t('sessions.acpDiffDrawerFilter')}
              onChange={(event) => setFilter(event.target.value)}
            />
            {filter && <button
              type="button"
              className={styles.processFilesClear}
              aria-label={t('sessions.acpProcessFilesFilterClear')}
              onClick={() => setFilter('')}
            >
              <Icon name="close" size={11} />
            </button>}
          </div>
        </div>}
        <div
          ref={fileListRef}
          className={styles.diffDrawerFileList}
          role="listbox"
          aria-label={t('sessions.acpDiffDrawerFiles')}
          aria-activedescendant={activeOptionId}
          tabIndex={0}
          onKeyDown={handleListKeyDown}
        >
          {filtered.length > 0 ? filtered.map((entry, index) => {
            const { name, folder } = fileChipParts(directory ?? '', entry.path);
            const selected = entry.path === activeEntry.path;
            return <div key={entry.path} className={styles.diffDrawerFileItem} data-selected={selected || undefined}>
              <button
                type="button"
                role="option"
                id={optionId(index)}
                aria-selected={selected}
                tabIndex={-1}
                className={styles.diffDrawerFileBtn}
                data-acp-diff-drawer-file={entry.path}
                title={entry.path}
                onClick={() => onSelectPath(entry.path)}
              >
                <span className={styles.diffDrawerFileTop}>
                  <span className={styles.diffDrawerChangeDot} data-change={entry.change} aria-hidden="true" />
                  <span className={styles.srOnly}>{t(changeBadgeKey(entry.change))}</span>
                  <span className={styles.diffDrawerFileName}>{name}</span>
                  {(entry.added > 0 || entry.removed > 0) && <span className={styles.diffDrawerFileDelta}>
                    {entry.added > 0 && <span className={styles.changedFilesAdded}>{t('sessions.acpDiffAdded', { count: entry.added })}</span>}
                    {entry.removed > 0 && <span className={styles.changedFilesRemoved}>{t('sessions.acpDiffRemoved', { count: entry.removed })}</span>}
                  </span>}
                </span>
                {folder && <span className={styles.diffDrawerFileFolder}>{folder}</span>}
              </button>
              <div className={styles.diffDrawerFileHoverActions}>
                {onLocateStep && <button
                  type="button"
                  className={styles.processFileLocate}
                  tabIndex={-1}
                  aria-label={t('sessions.acpDiffDrawerLocate')}
                  title={t('sessions.acpDiffDrawerLocate')}
                  onClick={() => onLocateStep(entry.lastStepId || entry.stepId)}
                >
                  <Icon name="arrowDown" size={11} />
                </button>}
                {onOpenPath && <button
                  type="button"
                  className={styles.processFileLocate}
                  tabIndex={-1}
                  aria-label={t('sessions.acpDiffDrawerOpenExternal')}
                  title={t('sessions.acpDiffDrawerOpenExternal')}
                  onClick={() => handleExternalOpen(entry)}
                >
                  <Icon name="arrowUpRight" size={11} />
                </button>}
              </div>
            </div>;
          }) : <p className={styles.processFilesEmpty}>{t('sessions.acpProcessFilesEmpty')}</p>}
        </div>
      </div>}

      <div
        className={`${styles.diffDrawerContent} ${inspectorStyles.diffContentRefined}`}
        data-acp-diff-content=""
        id={contentPanelId}
        role={hasFileStrip ? 'tabpanel' : undefined}
        aria-labelledby={hasFileStrip && activeIndex >= 0 ? pillId(activeIndex) : undefined}
      >
        {activeEntry.diffs.length > 1 && <div className={styles.diffDrawerPieceMeta}>
          <p className={styles.note}>{t('sessions.acpDiffDrawerStepCount', { count: activeEntry.diffs.length })}</p>
        </div>}

        {activeEntry.diffs.length > 0
          ? activeEntry.diffs.map((piece, index) => {
              const noticeKey = diffNoticeKey(piece.change);
              const multi = activeEntry.diffs.length > 1;
              return <div key={`${activeEntry.path}:${piece.stepId}:${index}`} className={styles.diffDrawerPiece} data-diff-change={piece.change}>
                {noticeKey && <p className={styles.fieldLabel} data-diff-label="">
                  {t(noticeKey, { path: piece.path, old: piece.oldPath ?? '' })}
                </p>}
                {piece.isBinary
                  ? <div className={styles.diffDrawerFallback}>
                    <p className={styles.note}>{t('sessions.acpDiffBinary', { path: shownPath })}</p>
                    <div className={styles.inlineActions}>
                      {onOpenTwiglane && <button
                        type="button"
                        className={styles.diffTwiglaneBtn}
                        data-acp-diff-open-twiglane=""
                        disabled={openingTwiglane}
                        onClick={handleOpenTwiglane}
                      >
                        <Icon name="branch" size={12} />
                        <span>{openingTwiglane ? t('sessions.acpDiffDrawerTwiglaneOpening') : t('sessions.acpDiffOpenTwiglaneFull')}</span>
                      </button>}
                      {onLocateStep && <button
                        type="button"
                        className={styles.action}
                        data-variant="secondary"
                        onClick={() => onLocateStep(piece.stepId)}
                      >
                        <Icon name="arrowDown" size={12} />
                        {t('sessions.acpDiffDrawerLocate')}
                      </button>}
                    </div>
                  </div>
                  : <AcpDiff
                    path={piece.path}
                    oldText={piece.oldText}
                    newText={piece.newText}
                    truncated={piece.truncated}
                    partial={piece.partial || piece.change === 'patch'}
                    oldPath={piece.oldPath}
                    label={multi ? t('sessions.acpDiffDrawerStepHeading', { index: index + 1, title: piece.stepTitle }) : undefined}
                    open
                    embedded
                    embeddedActions={multi && onLocateStep ? <button
                      type="button"
                      className={styles.linkAction}
                      onClick={() => onLocateStep(piece.stepId)}
                    >
                      {t('sessions.acpDiffDrawerLocate')}
                    </button> : undefined}
                    directory={directory}
                    onOpenPath={onOpenPath}
                    onOpenTwiglane={onOpenTwiglane ? handleOpenTwiglane : undefined}
                    twiglaneBusy={openingTwiglane}
                  />}
              </div>;
            })
          : <div className={styles.diffDrawerFallback} data-acp-diff-drawer-fallback="">
              <p className={styles.note}>{t('sessions.acpDiffDrawerNoDiff')}</p>
              <p className={styles.plainText}><code>{shownPath}</code></p>
              {activeEntry.summaries.length > 0 && <ul className={styles.diffDrawerSummaryList}>
                {activeEntry.summaries.map((summary, index) => <li key={index}>{summary}</li>)}
              </ul>}
              {(onOpenTwiglane || onLocateStep) && <div className={styles.inlineActions}>
                {onOpenTwiglane && <button
                  type="button"
                  className={styles.diffTwiglaneBtn}
                  data-acp-diff-open-twiglane=""
                  disabled={openingTwiglane}
                  onClick={handleOpenTwiglane}
                >
                  <Icon name="branch" size={12} />
                  <span>{openingTwiglane ? t('sessions.acpDiffDrawerTwiglaneOpening') : t('sessions.acpDiffOpenTwiglaneFull')}</span>
                </button>}
                {onLocateStep && <button
                  type="button"
                  className={styles.action}
                  data-variant="secondary"
                  onClick={() => onLocateStep(activeEntry.lastStepId || activeEntry.stepId)}
                >
                  <Icon name="arrowDown" size={12} />
                  {t('sessions.acpDiffDrawerLocate')}
                </button>}
              </div>}
            </div>}
      </div>
    </div>
  </aside>;
});
