import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import {
  ALL_GRID_TOPOLOGIES,
  maxPanesForTopology,
  type EffectiveWorkbenchGrid,
  type WorkbenchGridTopology,
} from './workbenchGridModel';
import styles from './WorkbenchGrid.module.css';

const GLYPH_CLASS: Record<WorkbenchGridTopology, string> = {
  '1': styles.glyph1,
  '2h': styles.glyph2h,
  '2v': styles.glyph2v,
  '3c': styles.glyph3c,
  '3m': styles.glyph3m,
  '4g': styles.glyph4g,
  '4c': styles.glyph4c,
};

const TOPOLOGY_LABEL_KEY: Record<WorkbenchGridTopology, string> = {
  '1': 'sessions.gridLayout1',
  '2h': 'sessions.gridLayout2h',
  '2v': 'sessions.gridLayout2v',
  '3c': 'sessions.gridLayout3c',
  '3m': 'sessions.gridLayout3m',
  '4g': 'sessions.gridLayout4g',
  '4c': 'sessions.gridLayout4c',
};

function TopologyGlyph({ topology }: { topology: WorkbenchGridTopology }) {
  const count = maxPanesForTopology(topology);
  return (
    <span className={`${styles.topologyGlyph} ${GLYPH_CLASS[topology]}`} aria-hidden="true">
      {Array.from({ length: count }, (_, idx) => <span key={idx} />)}
    </span>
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

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (wrapRef.current && event.target instanceof Node && !wrapRef.current.contains(event.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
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
  const triggerLabel = effective.collapsedByWidth
    ? t('sessions.gridCollapsedBadge', { count: maxPanesForTopology(effective.requestedTopology) })
    : effective.multiPane
      ? t('sessions.gridPaneCountBadge', { count: activeCount })
      : t('sessions.gridLayoutButton');

  return (
    <div ref={wrapRef} className={styles.pickerWrap} data-workbench-grid-picker="">
      <button
        type="button"
        className={styles.pickerTrigger}
        data-grid-picker-trigger=""
        data-active={effective.multiPane || effective.collapsedByWidth ? 'true' : undefined}
        data-collapsed={effective.collapsedByWidth ? 'true' : undefined}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={t('sessions.gridLayoutTitle')}
        title={effective.collapsedByWidth ? t('sessions.gridCollapsedHint') : t('sessions.gridLayoutHint')}
        onClick={() => setOpen((current) => !current)}
      >
        <TopologyGlyph topology={effective.effectiveTopology} />
        <span>{triggerLabel}</span>
      </button>

      {open && (
        <div className={styles.pickerPopover} role="dialog" aria-label={t('sessions.gridLayoutTitle')} data-grid-picker-popover="">
          <div className={styles.pickerHeader}>
            <span>{t('sessions.gridLayoutTitle')}</span>
            <span className={styles.pickerHint}>{t('sessions.gridKeyboardHint')}</span>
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
        </div>
      )}
    </div>
  );
}
