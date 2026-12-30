import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import type { RailSession } from '../railGroups';
import { stableTitle } from '../SessionTitle';
import { PaneSessionPicker } from './PaneSessionPicker';
import {
  ALL_GRID_TOPOLOGIES,
  maxPanesForTopology,
  type EffectiveWorkbenchGrid,
  type WorkbenchGridTopology,
} from './workbenchGridModel';
import styles from './WorkbenchGrid.module.css';

export const TOPOLOGY_LABEL_KEY: Record<WorkbenchGridTopology, string> = {
  '1': 'sessions.gridLayout1',
  '2h': 'sessions.gridLayout2h',
  '2v': 'sessions.gridLayout2v',
  '3c': 'sessions.gridLayout3c',
  '3m': 'sessions.gridLayout3m',
  '4g': 'sessions.gridLayout4g',
  '4c': 'sessions.gridLayout4c',
};

function TopologyGlyph({ topology, size = 16 }: { topology: WorkbenchGridTopology; size?: number }) {
  const strokeWidth = size <= 15 ? 1.8 : 1.65;
  return (
    <svg
      className={styles.topologyGlyph}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-topology-glyph={topology}
    >
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      {topology === '2h' && <line x1="12" y1="4.5" x2="12" y2="19.5" />}
      {topology === '2v' && <line x1="3.5" y1="12" x2="20.5" y2="12" />}
      {topology === '3c' && (
        <>
          <line x1="9.17" y1="4.5" x2="9.17" y2="19.5" />
          <line x1="14.83" y1="4.5" x2="14.83" y2="19.5" />
        </>
      )}
      {topology === '3m' && (
        <>
          <line x1="12" y1="4.5" x2="12" y2="19.5" />
          <line x1="12" y1="12" x2="20.5" y2="12" />
        </>
      )}
      {topology === '4g' && (
        <>
          <line x1="12" y1="4.5" x2="12" y2="19.5" />
          <line x1="3.5" y1="12" x2="20.5" y2="12" />
        </>
      )}
      {topology === '4c' && (
        <>
          <line x1="7.75" y1="4.5" x2="7.75" y2="19.5" />
          <line x1="12" y1="4.5" x2="12" y2="19.5" />
          <line x1="16.25" y1="4.5" x2="16.25" y2="19.5" />
        </>
      )}
    </svg>
  );
}

export type WorkbenchGridPickerProps = {
  effective: EffectiveWorkbenchGrid;
  sessions: readonly RailSession[];
  canAddPane: boolean;
  onSelectTopology: (topology: WorkbenchGridTopology) => void;
  onAssignPane: (id: string, replacing: string | null) => void;
  onFocusNextPane?: () => void;
};

// Single pane spans the first row. The following rows each pair two layouts
// with the same number of panes. Arrow keys preview focus, Enter applies.
function moveLayoutFocus(event: ReactKeyboardEvent<HTMLDivElement>) {
  if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
  const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
  const current = options.indexOf(event.target as HTMLButtonElement);
  if (current < 0) return;
  let next: number;
  switch (event.key) {
    case 'Home': next = 0; break;
    case 'End': next = options.length - 1; break;
    case 'ArrowRight': next = current + 1; break;
    case 'ArrowLeft': next = current - 1; break;
    case 'ArrowDown': next = current === 0 ? 1 : current + 2; break;
    case 'ArrowUp': next = Math.max(0, current - 2); break;
    default: return;
  }
  event.preventDefault();
  event.stopPropagation();
  options[next]?.focus();
}

export function WorkbenchGridPicker({
  effective,
  sessions,
  canAddPane,
  onSelectTopology,
  onAssignPane,
  onFocusNextPane,
}: WorkbenchGridPickerProps) {
  const { t } = useTranslation();
  const sessionCount = sessions.length;
  const [open, setOpen] = useState(false);
  const [chooser, setChooser] = useState<{ replace: string | null } | null>(null);
  const dialogId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [popoverBox, setPopoverBox] = useState<{ top: number; left: number; maxHeight: number } | null>(null);

  function backToLayouts() {
    const id = chooser?.replace;
    setChooser(null);
    requestAnimationFrame(() => {
      const panel = popoverRef.current;
      const selector = id ? `[data-grid-replace="${CSS.escape(id)}"]` : '[data-grid-add-pane]';
      (panel?.querySelector<HTMLButtonElement>(selector) ?? panel?.querySelector<HTMLButtonElement>('[aria-pressed="true"]'))?.focus();
    });
  }

  // A session can close externally while the chooser is open. Do not replace a different pane.
  useLayoutEffect(() => {
    if (!open || !chooser) return;
    if (chooser.replace ? !effective.multiPane || !effective.visiblePanes.includes(chooser.replace) : !canAddPane) {
      backToLayouts();
    }
  }, [open, chooser, effective, canAddPane]);

  useLayoutEffect(() => {
    if (!open) {
      setChooser(null);
      setPopoverBox(null);
      return undefined;
    }
    const updatePosition = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = popoverRef.current?.offsetWidth ?? 0;
      const margin = 8;
      if (!rect) {
        setPopoverBox({ top: 44, left: Math.max(margin, vw - width - margin), maxHeight: Math.max(180, vh - 56) });
        return;
      }
      const left = Math.max(margin, Math.min(rect.right - width, vw - width - margin));
      const estimatedHeight = popoverRef.current?.getBoundingClientRect().height || 260;
      const spaceBelow = vh - rect.bottom - margin;
      const spaceAbove = rect.top - margin;
      const openAbove = spaceBelow < Math.min(estimatedHeight, 220) && spaceAbove > spaceBelow;
      const top = openAbove
        ? Math.max(margin, rect.top - Math.min(estimatedHeight, spaceAbove) - 6)
        : Math.min(rect.bottom + 6, Math.max(margin, vh - 160));
      const maxHeight = Math.max(150, openAbove ? spaceAbove - 6 : vh - top - margin);
      setPopoverBox({ top, left, maxHeight });
    };
    updatePosition();
    const popover = popoverRef.current;
    const selected = popover?.querySelector<HTMLButtonElement>('[aria-pressed="true"]:not(:disabled)');
    (selected ?? popover?.querySelector<HTMLButtonElement>('button:not(:disabled)'))?.focus({ preventScroll: true });
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (!target) return;
      if (wrapRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) {
        if (chooser && event.target instanceof HTMLInputElement && event.target.value) return;
        event.preventDefault();
        event.stopPropagation();
        if (chooser) { backToLayouts(); return; }
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, chooser]);

  if (sessionCount < 2 && effective.requestedTopology === '1') return null;

  const activeCount = effective.multiPane ? effective.visiblePanes.length : 1;
  const requestedCount = maxPanesForTopology(effective.requestedTopology);
  const hint = effective.collapsedByWidth ? t('sessions.gridCollapsedHint')
    : effective.adaptedByWidth ? t('sessions.gridAdaptedHint', { layout: t(TOPOLOGY_LABEL_KEY[effective.effectiveTopology]) })
    : activeCount < requestedCount ? t('sessions.gridLimitedHint', { count: sessionCount }) : '';
  const showAdd = canAddPane;
  const showNext = effective.multiPane && !!onFocusNextPane;
  const triggerTopology: WorkbenchGridTopology = effective.collapsedByWidth
    ? effective.requestedTopology
    : effective.multiPane
      ? effective.effectiveTopology
      : '2h';
  const triggerBadge = effective.collapsedByWidth
    ? `1/${requestedCount}`
    : effective.multiPane
      ? String(activeCount)
      : null;
  const triggerAriaLabel = effective.collapsedByWidth
    ? `${t('sessions.gridLayoutTitle')} · ${t('sessions.gridCollapsedBadge', { count: requestedCount })}`
    : effective.multiPane
      ? `${t('sessions.gridLayoutTitle')} · ${t('sessions.gridPaneCountBadge', { count: activeCount })}`
      : t('sessions.gridLayoutTitle');

  const portalTarget = triggerRef.current?.closest('dialog') ?? (typeof document !== 'undefined' ? document.body : null);

  return (
    <div ref={wrapRef} className={styles.pickerWrap} data-workbench-grid-picker="">
      <button
        ref={triggerRef}
        type="button"
        className={styles.pickerTrigger}
        data-grid-picker-trigger=""
        data-active={effective.multiPane || effective.collapsedByWidth ? 'true' : undefined}
        data-collapsed={effective.collapsedByWidth ? 'true' : undefined}
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        aria-haspopup="dialog"
        aria-label={triggerAriaLabel}
        title={hint || t('sessions.gridLayoutHint')}
        onClick={() => setOpen((current) => !current)}
      >
        <TopologyGlyph topology={triggerTopology} size={15} />
        {triggerBadge && <span className={styles.pickerBadge} data-grid-picker-badge="">{triggerBadge}</span>}
      </button>

      {open && portalTarget && createPortal(
        <div
          id={dialogId}
          ref={popoverRef}
          className={styles.pickerPopover}
          role="dialog"
          aria-label={t('sessions.gridLayoutTitle')}
          data-grid-picker-popover=""
          data-workbench-popover="open"
          onBlur={(event) => {
            if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== triggerRef.current) setOpen(false);
          }}
          style={popoverBox ? { top: popoverBox.top, left: popoverBox.left, maxHeight: popoverBox.maxHeight } : { top: 44, right: 12 }}
        >
          {chooser ? (
            <PaneSessionPicker
              sessions={sessions}
              visible={effective.visiblePanes}
              replacing={chooser.replace}
              onBack={backToLayouts}
              onPick={id => {
                onAssignPane(id, chooser.replace);
                setOpen(false);
              }}
            />
          ) : <>
            <div className={styles.topologyGrid} onKeyDown={moveLayoutFocus}>
              {ALL_GRID_TOPOLOGIES.map((topology) => {
                const required = maxPanesForTopology(topology);
                const disabled = topology !== '1' && sessionCount < 2;
                const selected = effective.requestedTopology === topology;
                const label = t(TOPOLOGY_LABEL_KEY[topology]);
                return (
                  <button
                    key={topology}
                    type="button"
                    className={styles.topologyOption}
                    data-grid-topology-option={topology}
                    data-selected={selected ? 'true' : undefined}
                    aria-pressed={selected}
                    disabled={disabled}
                    title={disabled ? t('sessions.splitNeedsTwo') : sessionCount < required ? t('sessions.gridLimitedHint', { count: sessionCount }) : label}
                    onClick={() => {
                      onSelectTopology(topology);
                      setOpen(false);
                      triggerRef.current?.focus();
                    }}
                  >
                    <TopologyGlyph topology={topology} />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>

            {hint && <p className={styles.pickerHint} role="status" data-grid-collapsed-notice={effective.collapsedByWidth ? '' : undefined}>{hint}</p>}
            {(showAdd || showNext) && <div className={styles.pickerFooter}>
              {showAdd && (
                <button
                  type="button"
                  className={styles.pickerAction}
                  data-grid-add-pane=""
                  onClick={() => setChooser({ replace: null })}
                >
                  <Icon name="plus" size={11} />
                  <span>{t('sessions.gridAddPane')}</span>
                </button>
              )}
              {showNext && (
                <button
                  type="button"
                  className={styles.pickerAction}
                  data-grid-next-pane=""
                  onClick={() => {
                    onFocusNextPane();
                    setOpen(false);
                  }}
                >
                  <Icon name="arrowRight" size={11} />
                  <span>{t('sessions.gridNextPane')}</span>
                </button>
              )}
            </div>}
            {effective.multiPane && <div className={styles.placements}>
              <h3>{t('sessions.gridChangeSession')}</h3>
              {effective.visiblePanes.map((id, index) => {
                const row = sessions.find(item => item.session.id === id);
                if (!row) return null;
                const title = stableTitle(row.title);
                return <button key={id} type="button" className={styles.placement} data-grid-replace={id}
                  title={[title, row.groupLabel, row.branch].filter(Boolean).join(' · ')}
                  aria-label={t('sessions.gridReplace', { pane: index + 1, name: title })}
                  onClick={() => setChooser({ replace: id })}>
                  <span className={styles.slot}>{index + 1}</span>
                  <ToolIcon toolId={row.session.toolId} size={16} />
                  <span className={styles.placementName}>{title}</span>
                  <Icon name="chevronRight" size={14} />
                </button>;
              })}
            </div>}
          </>}
        </div>,
        portalTarget,
      )}
    </div>
  );
}
