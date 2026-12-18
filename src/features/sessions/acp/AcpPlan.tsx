import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpPlanEntry } from '../../../types/acp';
import { normalizePlanStatus, planPriorityKey, planStatusIcon, planStatusKey } from './acpView';
import styles from './acp.module.css';
import inspectorStyles from './AcpInspector.module.css';

/**
 * The agent's current plan, pinned above the timeline and foldable: progress as
 * done/total, an optional one-line summary of the active step while folded, and
 * each entry with its 5-state status (pending/in_progress/completed/skipped/failed)
 * and priority. A new plan replaces the old one whole; an empty plan hides the panel.
 * A plan whose every entry is completed or skipped (with no failures) folds to its
 * one-line progress (the reader may open it); any update that brings an unfinished
 * or failed entry opens it again. Only a change of the plan's content decides afresh,
 * so republished snapshots never undo the reader's own fold.
 */
export function AcpPlan({ entries }: { entries: AcpPlanEntry[] }) {
  const { t } = useTranslation();
  const normalized = useMemo(
    () => entries.map((entry) => ({ ...entry, status: normalizePlanStatus(entry.status) })),
    [entries],
  );
  const done = normalized.filter((entry) => entry.status === 'completed').length;
  const skipped = normalized.filter((entry) => entry.status === 'skipped').length;
  const failed = normalized.filter((entry) => entry.status === 'failed').length;
  const settled = done + skipped;
  const finished = normalized.length > 0 && failed === 0 && settled === normalized.length;
  const current = normalized.find((entry) => entry.status === 'in_progress') ?? null;
  const [open, setOpen] = useState(!finished);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const userCollapsedRef = useRef(false);
  const prevContentSigRef = useRef('');
  const prevFinishedRef = useRef(finished);
  // What the plan says (content + status) for scroll-tracking, and content-only for detecting
  // a brand new plan vs ordinary status ticks on the same plan.
  const signature = useMemo(() => JSON.stringify(normalized.map((entry) => [entry.status, entry.content])), [normalized]);
  const contentSignature = useMemo(() => JSON.stringify(normalized.map((entry) => entry.content)), [normalized]);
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
  if (!normalized.length) return null;
  return <details
    ref={detailsRef}
    className={`${styles.plan} ${inspectorStyles.inlinePlanRefined}`}
    open={open}
    data-acp-plan=""
    data-finished={finished || undefined}
    data-failed={failed > 0 || undefined}
    onToggle={(event) => {
      const next = event.currentTarget.open;
      userCollapsedRef.current = !finished && !next;
      setOpen(next);
    }}
  >
    <summary className={styles.planHead}>
      <Icon name="chevronRight" size={11} className={styles.disclosure} />
      <span className={styles.planIcon} aria-hidden="true"><Icon name={failed > 0 ? 'alert' : finished ? 'check' : 'list'} size={12} /></span>
      <span className={styles.planCount}>{t('sessions.acpPlan', { done, total: normalized.length })}</span>
      {failed > 0 && <span className={styles.planSummaryBadge} data-tone="failed" data-acp-plan-failed="">{t('sessions.acpPlanFailedCount', { count: failed })}</span>}
      {skipped > 0 && <span className={styles.planSummaryBadge} data-tone="skipped" data-acp-plan-skipped="">{t('sessions.acpPlanSkippedCount', { count: skipped })}</span>}
      {!open && current && <span className={styles.planCurrent} data-acp-plan-current="" title={current.content}>
        <span className={styles.planCurrentDot} aria-hidden="true" />
        <span className={styles.planCurrentText}>{t('sessions.acpPlanCurrent', { step: current.content })}</span>
      </span>}
      <span className={styles.planMeter} role="progressbar" aria-label={t('sessions.acpPlanProgress')} aria-valuemin={0} aria-valuemax={normalized.length} aria-valuenow={settled}>
        <span style={{ width: `${Math.round((settled / normalized.length) * 100)}%` }} />
      </span>
    </summary>
    <ol className={styles.planList}>
      {normalized.map((entry, index) => {
        const showStateWord = entry.status === 'in_progress' || entry.status === 'failed' || entry.status === 'skipped';
        const statusGlyph = entry.status === 'pending'
          ? <span className={styles.planDot} />
          : entry.status === 'in_progress'
            ? <span className={styles.planPulseDot} />
            : <Icon name={planStatusIcon(entry.status)} size={entry.status === 'completed' ? 12 : 11} />;
        return <li key={index} data-status={entry.status} data-priority={entry.priority}>
          <span className={styles.planStatus} aria-hidden="true">{statusGlyph}</span>
          <span className={styles.planText}>{entry.content}</span>
          {/* Concise semantic markers for active, failed, skipped, and open high-priority entries; full state stays available to screen readers. */}
          <span className={styles.planMeta}>
            {entry.priority === 'high' && entry.status !== 'completed' && entry.status !== 'skipped'
              ? <span className={styles.planPriority} data-priority={entry.priority}>{t(planPriorityKey(entry.priority))}</span>
              : <span className={styles.srOnly}>{t(planPriorityKey(entry.priority))}</span>}
            <span className={showStateWord ? styles.planState : styles.srOnly}>{t(planStatusKey(entry.status))}</span>
          </span>
        </li>;
      })}
    </ol>
  </details>;
}
