import { lazy, memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../../components/GuideDialog';
import { Icon } from '../../../components/Icon';
import type { AcpPlanEntry } from '../../../types/acp';
import { planProgress } from './timelineModel';
import { normalizePlanStatus, planPriorityKey, planStatusIcon, planStatusKey, visibleControls } from './acpView';
import styles from './acp.module.css';

const MarkdownView = lazy(() => import('../../../components/MarkdownView').then((module) => ({ default: memo(module.default) })));

/** The current step stays in view while the plan runs. Completing it folds the steps once. */
export function AcpPlan({
  entries,
  markdown = null,
  planId,
  onOpenExternal,
  defaultOpen = false,
  onCollapse,
}: {
  entries: AcpPlanEntry[];
  markdown?: string | null;
  planId?: string;
  /** Opened on request, e.g. a finished plan read from the More menu. */
  defaultOpen?: boolean;
  /** The reader folded the plan. */
  onCollapse?: () => void;
  onOpenExternal?: (url: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const normalized = useMemo(
    () => entries.map((entry) => ({ ...entry, status: normalizePlanStatus(entry.status) })),
    [entries],
  );
  const { done, skipped, failed, finished } = planProgress(normalized);
  const settled = done + skipped;
  const current = normalized.find((entry) => entry.status === 'in_progress') ?? null;
  const [open, setOpen] = useState(defaultOpen);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const [sheet, setSheet] = useState(false);
  // A plan in the top row of a short split has no room to expand above the
  // reply and composer. Open it on demand, never pop up a dialog on resize.
  useLayoutEffect(() => {
    const anchor = detailsRef.current?.closest('[data-acp-plan-anchor]');
    const pane = anchor?.closest<HTMLElement>('[data-acp-body]');
    if (!pane || !open) return;
    const isShort = () => pane.clientHeight > 0 && pane.clientHeight <= 340;
    if (isShort()) {
      setSheet(true);
      setOpen(false);
      return;
    }
    const observer = new ResizeObserver(() => {
      if (isShort() && detailsRef.current) detailsRef.current.open = false;
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, [open]);
  const prevFinishedRef = useRef(finished);
  const signature = useMemo(() => JSON.stringify(normalized.map((entry) => [entry.status, entry.content])), [normalized]);

  // Auto-fold when transitioning from active to all-finished (the reader may still open on demand).
  useEffect(() => {
    const justFinished = !prevFinishedRef.current && finished;
    prevFinishedRef.current = finished;
    if (justFinished) {
      setOpen(false);
      if (detailsRef.current) detailsRef.current.open = false;
    }
  }, [finished]);

  // Keep the active step visible inside an expanded scrollable plan panel.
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
        const context = panel.clientHeight - head >= 2 * row.offsetHeight ? row.offsetHeight : 0;
        panel.scrollTop = Math.max(0, top - head - context);
      }
    };
    reveal();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(reveal);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [signature, open]);

  const trimmedMarkdown = markdown?.trim() ? markdown : null;
  if (!normalized.length && !trimmedMarkdown) return null;

  const contents = <>
    {normalized.length > 0 && <ol className={styles.planList}>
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
          <span className={styles.planMeta}>
            {entry.priority === 'high' && entry.status !== 'completed' && entry.status !== 'skipped'
              ? <span className={styles.planPriority} data-priority={entry.priority}>{t(planPriorityKey(entry.priority))}</span>
              : <span className={styles.srOnly}>{t(planPriorityKey(entry.priority))}</span>}
            <span className={showStateWord ? styles.planState : styles.srOnly}>{t(planStatusKey(entry.status))}</span>
          </span>
        </li>;
      })}
    </ol>}
    {trimmedMarkdown && <div className={styles.planMarkdown}>
      <Suspense fallback={<pre className={styles.planMarkdownFallback}>{visibleControls(trimmedMarkdown)}</pre>}>
        <MarkdownView text={trimmedMarkdown} tone="chat" onOpenExternal={onOpenExternal} />
      </Suspense>
    </div>}
  </>;
  return <>
    <details
      ref={detailsRef}
      className={styles.plan}
      open={open}
      data-acp-plan=""
      data-plan-id={planId || undefined}
      data-finished={finished || undefined}
      data-failed={failed > 0 || undefined}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        if (!sheet) setOpen(next);
        if (open && !next && !sheet) onCollapse?.();
      }}
    >
      <summary className={styles.planHead}>
        <Icon name="chevronRight" size={11} className={styles.disclosure} />
        <span className={styles.planCount}>{normalized.length ? t('sessions.acpPlan', { done, total: normalized.length }) : t('sessions.acpPlanTitle')}</span>
        {failed > 0 && <span className={styles.planSummaryBadge} data-tone="failed" data-acp-plan-failed="">{t('sessions.acpPlanFailedCount', { count: failed })}</span>}
        {skipped > 0 && <span className={styles.planSummaryBadge} data-tone="skipped" data-acp-plan-skipped="">{t('sessions.acpPlanSkippedCount', { count: skipped })}</span>}
        {!open && current && <span className={styles.planCurrent} data-acp-plan-current="" title={current.content}>
          <span className={styles.planCurrentDot} aria-hidden="true" />
          <span className={styles.planCurrentText}>{t('sessions.acpPlanCurrent', { step: current.content })}</span>
        </span>}
        {normalized.length > 0 && <span className={finished ? styles.srOnly : styles.planMeter} role="progressbar" aria-label={t('sessions.acpPlanProgress')} aria-valuemin={0} aria-valuemax={normalized.length} aria-valuenow={settled}>
          <span style={{ width: `${Math.round((settled / normalized.length) * 100)}%` }} />
        </span>}
      </summary>
      {!sheet && contents}
    </details>
    {sheet && <GuideDialog open title={t('sessions.acpPlanTitle')} onClose={() => {
      setSheet(false);
      onCollapse?.();
    }}>
      <div className={styles.plan} data-acp-plan-sheet="">{contents}</div>
    </GuideDialog>}
  </>;
}
