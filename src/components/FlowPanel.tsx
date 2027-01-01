import { useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { PageVisibility } from '../lib/pageVisibility';
import { Icon, type IconName } from './Icon';
import { SidePanel } from './SidePanel';
import type { FocusFallback } from './useModalSurface';
import { Button } from './ui';
import styles from './FlowPanel.module.css';

export type FlowStep = 'source' | 'preview' | 'confirm' | 'result';
const STEPS: readonly FlowStep[] = ['source', 'preview', 'confirm', 'result'];

type FlowPanelProps = {
  open: boolean;
  step: FlowStep;
  title: string;
  hint?: string;
  /** A write is under way: nothing leaves the panel until it ends. */
  busy?: boolean;
  /** Closing would lose something the reader typed, so it asks first, inside the panel. */
  dirty?: boolean;
  fallbackFocus?: FocusFallback;
  onClose: () => void;
  onBack?: () => void;
  /** A function gets the guarded close, for a cancel button that must not skip the question. */
  footer?: ReactNode | ((close: () => void) => ReactNode);
  children: ReactNode;
};

/**
 * One flow from a source to a result in a side panel: source, preview, confirm, result. Questions are
 * asked inside it, never in a dialog on top. It steps aside while its page is hidden and keeps its state.
 */
export function FlowPanel({ open, step, title, hint, busy = false, dirty = false, fallbackFocus, onClose, onBack, footer, children }: FlowPanelProps) {
  const { t } = useTranslation();
  const visible = useContext(PageVisibility);
  const [leaving, setLeaving] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  const stay = useRef<HTMLButtonElement>(null);
  const before = useRef<HTMLElement | null>(null);
  const questionId = useId();

  useEffect(() => { if (!open) setLeaving(false); }, [open]);
  // The control that led to the next step is often gone with the last one.
  const shownStep = useRef(step);
  useEffect(() => {
    if (shownStep.current === step) return;
    shownStep.current = step;
    const dialog = content.current?.closest('dialog');
    if (dialog?.open && !dialog.contains(document.activeElement)) dialog.focus({ preventScroll: true });
  }, [step]);
  useEffect(() => { if (leaving) stay.current?.focus({ preventScroll: true }); }, [leaving]);

  function requestClose() {
    if (busy || leaving) return;
    if (!dirty) { onClose(); return; }
    before.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setLeaving(true);
  }
  function keep() {
    setLeaving(false);
    requestAnimationFrame(() => {
      const dialog = content.current?.closest('dialog');
      // The question is gone with its focus. Whoever is in a field again by now stays there.
      if (document.activeElement !== document.body && document.activeElement !== dialog) return;
      (before.current?.isConnected && dialog?.contains(before.current) ? before.current : dialog)?.focus({ preventScroll: true });
    });
  }

  const active = STEPS.indexOf(step);
  return <SidePanel
    open={open}
    wide
    suspended={!visible}
    title={title}
    hint={hint}
    closeDisabled={busy}
    fallbackFocus={fallbackFocus}
    onClose={requestClose}
    onEscape={leaving ? keep : requestClose}
    onBack={leaving ? undefined : onBack}
    footer={leaving
      ? <div className={styles.leave} role="group" aria-labelledby={questionId} data-flow-leave="">
        <p id={questionId} role="alert"><strong>{t('common.flow.leaveTitle')}</strong> {t('common.flow.leaveDetail')}</p>
        <Button ref={stay} onClick={keep}>{t('common.flow.stay')}</Button>
        <Button variant="danger" onClick={onClose}>{t('common.flow.leave')}</Button>
      </div>
      : typeof footer === 'function' ? footer(requestClose) : footer}
  >
    <div ref={content} className={styles.content} data-flow-step={step} inert={leaving}>
      <ol className={styles.steps} aria-label={t('common.flow.stepsLabel')}>
        {STEPS.map((name, index) => <li key={name} aria-current={index === active ? 'step' : undefined} data-done={index < active || undefined}>
          <span className={styles.stepMark} aria-hidden="true">{index < active ? <Icon name="check" size={12} /> : index + 1}</span>
          {t(`common.flow.step.${name}`)}
        </li>)}
      </ol>
      {children}
    </div>
  </SidePanel>;
}

/** Pushes the actions that follow it to the right edge of a footer. */
export function FlowGap() { return <span className={styles.gap} />; }

export type FlowRowState = 'waiting' | 'running' | 'ok' | 'failed' | 'warning' | 'skipped';
const ROW_ICONS: Record<FlowRowState, IconName> = { waiting: 'clock', running: 'refresh', ok: 'check', failed: 'alert', warning: 'info', skipped: 'minimize' };

/** One item of a flow. Its state is an icon and words, never the color alone. */
export function FlowRow({ state, status, title, meta, reason, actions, children, ...data }: {
  state: FlowRowState; status: string; title: ReactNode; meta?: ReactNode; reason?: ReactNode; actions?: ReactNode; children?: ReactNode; [key: `data-${string}`]: string | undefined;
}) {
  return <li {...data} className={styles.row} data-state={state}>
    <div className={styles.rowHead}>
      <span className={styles.rowIcon} aria-hidden="true"><Icon name={ROW_ICONS[state]} size={14} /></span>
      <div className={styles.rowText}>
        <strong>{title}</strong>
        <span className={styles.rowStatus}>{status}</span>
        {meta && <span className={styles.rowMeta}>{meta}</span>}
      </div>
      {actions && <div className={styles.rowActions}>{actions}</div>}
    </div>
    {reason && <p className={styles.rowReason}>{reason}</p>}
    {children}
  </li>;
}

export function FlowRows({ label, children }: { label: string; children: ReactNode }) {
  return <ul className={styles.rows} aria-label={label}>{children}</ul>;
}

/** How far a list of items is, what is under way, and the way to stop. The one under way always finishes. */
export function FlowProgress({ done, total, names, stopping, onStop, stopLabel }: { done: number; total: number; names: string[]; stopping: boolean; onStop?: () => void; stopLabel?: string }) {
  const { t } = useTranslation();
  const label = t('common.flow.progress', { done, total });
  return <div className={styles.progress} data-flow-progress="">
    <div className={styles.progressText} role="status">
      <strong>{label}</strong>
      <span>{stopping ? t('common.flow.stopping') : names.length ? t('common.flow.current', { names: names.slice(0, 3).join(' · ') }) : ''}</span>
    </div>
    {onStop && <Button size="sm" disabled={stopping} onClick={onStop}>{stopLabel ?? t('common.flow.stop')}</Button>}
    <div className={styles.track} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
      <span style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
    </div>
  </div>;
}
