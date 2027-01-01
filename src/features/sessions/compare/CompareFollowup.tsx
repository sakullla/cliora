import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { Button, IconButton } from '../../../components/ui';
import { errorMessage } from '../../../lib/feedback';
import type { BroadcastOutcome } from './compareBroadcast';
import type { CompareCandidateRecord } from './compareGroupModel';
import {
  changeCompareView, followupTargets, sendFollowup, toggleFollowupTarget, writeFollowup, type CompareViewMemory, type UnsentFollowup,
} from './compareWorkspaceModel';
import styles from './CompareWorkspace.module.css';

const reasons = (failed: BroadcastOutcome['failed']) => failed.map((item) => `${item.label}: ${item.reason}`).join(' · ');

/** One message to several candidates, always at the bottom of the page. */
export function CompareFollowup({ memory, available, primary, onSend }: {
  memory: CompareViewMemory;
  available: readonly CompareCandidateRecord[];
  primary: boolean;
  onSend: (ids: string[], text: string) => Promise<BroadcastOutcome>;
}) {
  const { t } = useTranslation();
  const { state, followup: { busy, outcome, error, unsent } } = memory.view;
  const targets = followupTargets(state, available);
  if (!available.length && !state.text && !unsent.length && !busy && !error) return null;
  const explain = (value: unknown) => errorMessage(value ?? t('sessions.compareBroadcastFailed'));
  const send = () => void sendFollowup(memory, targets, onSend, explain);
  const again = (item: UnsentFollowup) => item.ids.filter((id) => available.some((entry) => entry.id === id));
  const status = outcome ? [
    outcome.sent && t('sessions.compareBroadcastSent', { count: outcome.sent }),
    outcome.queued && t('sessions.compareBroadcastQueued', { count: outcome.queued }),
  ].filter(Boolean).join(' · ') : '';
  const problem = error || (outcome && !outcome.sent && !outcome.queued && !outcome.failed.length ? t('sessions.compareBroadcastSessionEnded')
    : outcome?.failed.length && state.targets ? t('sessions.compareBroadcastPartialFail', { items: reasons(outcome.failed) }) : '');

  return <section className={styles.followup} data-compare-broadcast="" aria-label={t('sessions.compareBroadcastTitle')}>
    {unsent.map((item) => <div key={item.id} className={styles.unsent} data-compare-unsent={item.id}>
      <p role="alert"><strong>{item.text}</strong>{t('sessions.compareBroadcastPartialFail', { items: reasons(item.failed) })}</p>
      {again(item).length > 0 && <Button size="sm" data-compare-unsent-retry="" disabled={busy} icon={<Icon name="refresh" size={13} />}
        onClick={() => void sendFollowup(memory, again(item), onSend, explain, item)}>{t('sessions.compareRetryFailed')}</Button>}
      <IconButton size="sm" disabled={busy} aria-label={t('common.dismissError')} title={t('common.dismissError')} icon={<Icon name="close" size={13} />}
        onClick={() => changeCompareView(memory, { followup: { unsent: memory.view.followup.unsent.filter((entry) => entry.id !== item.id) } })} />
    </div>)}
    {available.length > 0 ? <div className={styles.targets} role="group" aria-label={t('sessions.compareSendTo')}>
      <span className={styles.label} aria-hidden="true">{t('sessions.compareSendTo')}</span>
      {available.map((item) => {
        const selected = targets.includes(item.id);
        return <label key={item.id} className={styles.targetChip} data-selected={selected || undefined} data-disabled={busy || undefined}>
          <input type="checkbox" checked={selected} disabled={busy} data-compare-broadcast-target={item.id}
            onChange={(event) => toggleFollowupTarget(memory, item.id, event.target.checked)} />
          <Icon name="check" size={11} className={styles.chipCheck} aria-hidden="true" />
          <span title={item.label}>{item.label}</span>
        </label>;
      })}
    </div> : <p className={styles.quiet}>{t('sessions.compareNobodyToAsk')}</p>}
    <div className={styles.field}>
      {/* Stays open while a message is on its way: what is typed meanwhile is the next one. */}
      <textarea rows={Math.min(6, state.text.split('\n').length)} value={state.text} data-compare-broadcast-input=""
        placeholder={t('sessions.compareBroadcastPlaceholder')} aria-label={t('sessions.compareBroadcastTitle')}
        onChange={(event) => writeFollowup(memory, event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          event.preventDefault();
          if (!event.repeat) send();
        }} />
      <Button variant={primary ? 'primary' : 'secondary'} data-compare-broadcast-send="" loading={busy} disabled={!state.text.trim() || !targets.length}
        icon={<Icon name="arrowUp" size={13} />} onClick={send}>{t(busy ? 'sessions.compareBroadcasting' : 'sessions.compareBroadcastSend')}</Button>
    </div>
    {status && <p className={styles.quiet} role="status" data-compare-broadcast-status="">{status}</p>}
    {problem && <p className={styles.failure} role="alert" data-compare-broadcast-error="">{problem}</p>}
  </section>;
}
