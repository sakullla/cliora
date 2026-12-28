import { useState } from 'react';
import { normalizePlanStatus } from '@cliora/features/sessions/acp/acpView';
import { planProgress, resolveActivePlan } from '@cliora/features/sessions/acp/timelineModel';
import type { AcpSessionSnapshot } from '@cliora/types/acp';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { BottomSheet } from '../BottomSheet';
import { IconCheck } from '../Icons';
import { MarkdownProse } from '../MarkdownProse';
import styles from './PlanLine.module.css';

/** The plan as one line, until every step is completed or skipped. */
export function PlanLine({ snapshot }: { snapshot: AcpSessionSnapshot }) {
  const { t } = useMobileI18n();
  const [open, setOpen] = useState(false);
  const plan = resolveActivePlan(snapshot);
  const progress = planProgress(plan?.entries ?? []);
  if (!plan || progress.finished) return null;

  const { entries } = plan;
  const current = entries.find((entry) => normalizePlanStatus(entry.status) === 'in_progress')
    ?? entries.find((entry) => normalizePlanStatus(entry.status) === 'pending')
    ?? entries.find((entry) => normalizePlanStatus(entry.status) === 'failed');
  const count = progress.total > 0
    ? t('chat.plan.progress', { done: progress.done + progress.skipped, total: progress.total })
    : t('chat.plan');
  return (
    <>
      <button type="button" className={styles.line} aria-haspopup="dialog" onClick={() => setOpen(true)} data-testid="chat-plan-line">
        <span className={styles.count}>{count}</span>
        {progress.failed > 0 && <span className={styles.failed}>{t('acp.plan.failedCount', { count: progress.failed })}</span>}
        {current && <span className={styles.step}>{current.content}</span>}
      </button>
      <PlanSheet snapshot={snapshot} open={open} onClose={() => setOpen(false)} />
    </>
  );
}

export function PlanSheet({ snapshot, open, onClose }: { snapshot: AcpSessionSnapshot; open: boolean; onClose: () => void }) {
  const { t } = useMobileI18n();
  const plan = open ? resolveActivePlan(snapshot) : null;
  return (
    <BottomSheet open={open && plan !== null} onClose={onClose} title={t('chat.plan')} testId="chat-plan-sheet">
      <ol className={styles.steps}>
        {plan?.entries.map((entry, index) => {
          const status = normalizePlanStatus(entry.status);
          return (
            <li key={index} className={styles.entry} data-status={status}>
              <span className={styles.mark} aria-hidden="true">
                {status === 'completed' ? <IconCheck size={16} /> : <span className={styles.dot} />}
              </span>
              <span className={styles.content}>{entry.content}</span>
              {status === 'failed' && <span className={styles.failed}>{t('acp.tool.failed')}</span>}
              {status === 'skipped' && <span>{t('chat.plan.skipped')}</span>}
              {status === 'completed' && <span className={styles.spoken}>{t('chat.plan.done')}</span>}
              {status === 'in_progress' && <span className={styles.spoken}>{t('acp.tool.in_progress')}</span>}
            </li>
          );
        })}
      </ol>
      {plan?.markdown && <MarkdownProse text={plan.markdown} />}
    </BottomSheet>
  );
}
