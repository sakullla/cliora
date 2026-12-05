import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpPlanEntry } from '../../../types/acp';
import { planPriorityKey, planStatusIcon, planStatusKey } from './acpView';
import styles from './acp.module.css';
import inspectorStyles from './AcpInspector.module.css';

/**
 * The agent's current plan, pinned above the timeline and foldable: progress as
 * done/total, an optional one-line summary of the active step while folded, and
 * each entry with its status (icon and word) and priority. A new plan replaces
 * the old one whole; an empty plan hides the panel. A plan whose every entry is
 * done folds to its one-line progress (the reader may open it); any update that
 * brings an unfinished entry opens it again. Only a change of the plan's content
 * decides afresh, so republished snapshots never undo the reader's own fold.
 */
export function AcpPlan({ entries }: { entries: AcpPlanEntry[] }) {
  const { t } = useTranslation();
  const done = entries.filter((entry) => entry.status === 'completed').length;
  const finished = entries.length > 0 && done === entries.length;
  const current = entries.find((entry) => entry.status === 'in_progress') ?? null;
  const [open, setOpen] = useState(!finished);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const userCollapsedRef = useRef(false);
  const prevContentSigRef = useRef('');
  const prevFinishedRef = useRef(finished);
  // What the plan says (content + status) for scroll-tracking, and content-only for detecting
  // a brand new plan vs ordinary status ticks on the same plan.
  const signature = useMemo(() => JSON.stringify(entries.map((entry) => [entry.status, entry.content])), [entries]);
  const contentSignature = useMemo(() => JSON.stringify(entries.map((entry) => entry.content)), [entries]);
  // Finished plans auto-fold. Unfinished plans auto-open when a brand new plan arrives or
  // re-opens from finished, while respecting the reader's manual fold during ordinary ticks.
  useEffect(() => {
    const planChanged = prevContentSigRef.current !== '' && prevContentSigRef.current !== contentSignature;
    const reopenedFromFinished = prevFinishedRef.current && !finished;
    prevContentSigRef.current = contentSignature;
    prevFinishedRef.current = finished;
    if (finished) {
      userCollapsedRef.current = false;
      setOpen(false);
      if (detailsRef.current) detailsRef.current.open = false;
      return;
    }
    if (planChanged || reopenedFromFinished || !userCollapsedRef.current) {
      userCollapsedRef.current = false;
      setOpen(true);
      if (detailsRef.current) detailsRef.current.open = true;
    }
  }, [signature, contentSignature, finished]);
  // A long plan scrolls inside its own panel: keep the step in progress in view as the
  // plan advances, without moving anything outside the panel.
  // The panel may first lay out hidden (a background pane) or resize with the window, so
  // the check runs again whenever its own box changes; a reader's scroll is not a resize.
  useEffect(() => {
    const panel = detailsRef.current;
    if (!open || !panel) return undefined;
    const reveal = () => {
      if (panel.scrollHeight <= panel.clientHeight) return;
      const row = panel.querySelector<HTMLElement>('li[data-status="in_progress"]');
      if (!row) return;
      const head = panel.querySelector<HTMLElement>('summary')?.offsetHeight ?? 0;
      const top = row.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop;
      if (top - head < panel.scrollTop || top + row.offsetHeight > panel.scrollTop + panel.clientHeight) {
        panel.scrollTop = Math.max(0, top - head - row.offsetHeight);
      }
    };
    reveal();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(reveal);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [signature, open]);
  if (!entries.length) return null;
  return <details
    ref={detailsRef}
    className={`${styles.plan} ${inspectorStyles.inlinePlanRefined}`}
    open={open}
    data-acp-plan=""
    data-finished={finished || undefined}
    onToggle={(event) => {
      const next = event.currentTarget.open;
      userCollapsedRef.current = !finished && !next;
      setOpen(next);
    }}
  >
    <summary className={styles.planHead}>
      <Icon name="chevronRight" size={12} className={styles.disclosure} />
      <span className={styles.planIcon} aria-hidden="true"><Icon name={finished ? 'check' : 'list'} size={12} /></span>
      <span className={styles.planCount}>{t('sessions.acpPlan', { done, total: entries.length })}</span>
      {!open && current && <span className={styles.planCurrent} data-acp-plan-current="" title={current.content}>
        <span className={styles.planCurrentDot} aria-hidden="true" />
        <span className={styles.planCurrentText}>{t('sessions.acpPlanCurrent', { step: current.content })}</span>
      </span>}
      <span className={styles.planMeter} role="progressbar" aria-label={t('sessions.acpPlanProgress')} aria-valuemin={0} aria-valuemax={entries.length} aria-valuenow={done}>
        <span style={{ width: `${Math.round((done / entries.length) * 100)}%` }} />
      </span>
    </summary>
    <ol className={styles.planList}>
      {entries.map((entry, index) => <li key={index} data-status={entry.status} data-priority={entry.priority}>
        <span className={styles.planStatus}><Icon name={planStatusIcon(entry.status)} size={11} /></span>
        <span className={styles.planText}>{entry.content}</span>
        {/* The glyph already tells done from waiting: only the step in progress and a
            high priority still to do are worth words; the rest is for assistive tech. */}
        <span className={styles.planMeta}>
          {entry.priority === 'high' && entry.status !== 'completed'
            ? <span className={styles.planPriority} data-priority={entry.priority}>{t(planPriorityKey(entry.priority))}</span>
            : <span className={styles.srOnly}>{t(planPriorityKey(entry.priority))}</span>}
          <span className={entry.status === 'in_progress' ? styles.planState : styles.srOnly}>{t(planStatusKey(entry.status))}</span>
        </span>
      </li>)}
    </ol>
  </details>;
}
