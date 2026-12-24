import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import {
  ALL_GRID_TOPOLOGIES,
  maxPanesForTopology,
  type EffectiveWorkbenchGrid,
  type WorkbenchGridTopology,
} from './workbenchGridModel';
import styles from './WorkbenchGrid.module.css';

const TOPOLOGY_LABEL_KEY: Record<WorkbenchGridTopology, string> = {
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
  sessionCount: number;
  canAddPane: boolean;
  onSelectTopology: (topology: WorkbenchGridTopology) => void;
  onAddPane?: () => void;
  onFocusNextPane?: () => void;
};

/**
 * Compact stage-bar grid layout picker for switching between 1, 2h, 2v, 3c, 3m, 4g, and 4c
 * topologies (R10). Shows narrow-width collapse state honestly when < 860px.
 */
export function WorkbenchGridPicker({
  effective,
  sessionCount,
  canAddPane,
  onSelectTopology,
  onAddPane,
  onFocusNextPane,
}: WorkbenchGridPickerProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [popoverBox, setPopoverBox] = useState<{ top: number; left: number; maxHeight: number } | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setPopoverBox(null);
      return undefined;
    }
    const updatePosition = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = Math.min(256, vw - 16);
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
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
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
  }, [open]);

  if (sessionCount < 2 && effective.requestedTopology === '1') return null;

  const activeCount = effective.multiPane ? effective.visiblePanes.length : 1;
  const requestedCount = maxPanesForTopology(effective.requestedTopology);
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
        aria-haspopup="menu"
        aria-label={triggerAriaLabel}
        title={effective.collapsedByWidth ? t('sessions.gridCollapsedHint') : t('sessions.gridLayoutHint')}
        onClick={() => setOpen((current) => !current)}
      >
        <TopologyGlyph topology={triggerTopology} size={15} />
        {triggerBadge && <span className={styles.pickerBadge} data-grid-picker-badge="">{triggerBadge}</span>}
      </button>

      {open && portalTarget && createPortal(
        <div
          ref={popoverRef}
          className={styles.pickerPopover}
          role="dialog"
          aria-label={t('sessions.gridLayoutTitle')}
          data-grid-picker-popover=""
          data-workbench-popover="open"
          style={popoverBox ? { top: popoverBox.top, left: popoverBox.left, maxHeight: popoverBox.maxHeight } : { top: 44, right: 12 }}
        >
          <div className={styles.pickerHeader}>
            <span>{t('sessions.gridLayoutTitle')}</span>
          </div>

          {effective.collapsedByWidth && (
            <div className={styles.pickerCollapsedNotice} role="status" data-grid-collapsed-notice="">
              <Icon name="info" size={13} />
              <span>{t('sessions.gridCollapsedHint')}</span>
            </div>
          )}

          <div className={styles.topologyGrid}>
            {ALL_GRID_TOPOLOGIES.map((topology) => {
              const required = maxPanesForTopology(topology);
              const disabled = topology !== '1' && sessionCount < 2;
              const selected = effective.requestedTopology === topology;
              return (
                <button
                  key={topology}
                  type="button"
                  className={styles.topologyOption}
                  data-grid-topology-option={topology}
                  data-selected={selected ? 'true' : undefined}
                  disabled={disabled}
                  title={disabled ? t('sessions.splitNeedsTwo') : t(TOPOLOGY_LABEL_KEY[topology])}
                  onClick={() => {
                    onSelectTopology(topology);
                    setOpen(false);
                  }}
                >
                  <TopologyGlyph topology={topology} />
                  <span>{t(TOPOLOGY_LABEL_KEY[topology])}</span>
                  {required > sessionCount && topology !== '1' && !disabled && (
                    <span className={styles.pickerHint}>({sessionCount}/{required})</span>
                  )}
                </button>
              );
            })}
          </div>

          <div className={styles.pickerFooter}>
            {onAddPane && (
              <button
                type="button"
                className={styles.pickerAction}
                data-grid-add-pane=""
                disabled={!canAddPane}
                onClick={() => {
                  onAddPane();
                  setOpen(false);
                }}
              >
                <Icon name="plus" size={11} />
                <span>{t('sessions.gridAddPane')}</span>
              </button>
            )}
            {onFocusNextPane && effective.multiPane && (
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
          </div>
        </div>,
        portalTarget,
      )}
    </div>
  );
}
