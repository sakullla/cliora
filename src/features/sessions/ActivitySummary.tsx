import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import type { AcpSessionSnapshot, AcpTimelineItem } from '../../types/acp';
import { activityAfter, activityCursor, isActivityError, taskChanges } from './taskCenterModel';
import { VerificationSummary } from './VerificationSummary';
import styles from './AcpConversation.module.css';

type Props = {
  active: boolean;
  snapshot: AcpSessionSnapshot;
  onLocate: (id: string) => void;
  onReview: () => void;
  onVerify?: () => void;
  onGit?: () => void;
};

function describe(items: AcpTimelineItem[], sinceAway: boolean) {
  const first = items.find(item => item.kind !== 'turn' && !(item.kind === 'message' && item.role === 'thought'));
  let error: AcpTimelineItem | undefined;
  for (const item of items) if (isActivityError(item)) error = item;
  const changes = taskChanges(items);
  if (!changes.replies && !changes.files.length && !changes.commands && !error) return null;
  if (!sinceAway && !changes.files.length && !changes.commands && !error) return null;
  return { ...changes, first: first?.id, error: error?.id, sinceAway, scope: new Set(items.map(item => item.id)) };
}

export function ActivitySummary({ active, snapshot, onLocate, onReview, onVerify, onGit }: Props) {
  const { t, i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const [summary, setSummary] = useState<ReturnType<typeof describe>>(null);
  const cursor = useRef<ReturnType<typeof activityCursor> | null>(null);
  const lastTail = useRef(snapshot.timeline.at(-1)?.id);
  const tail = snapshot.timeline.at(-1);
  const waiting = snapshot.pending.length > 0;
  // Work is proportional to the timeline only on a visibility change or
  // turn boundary. A streaming message keeps its id across token updates.
  useLayoutEffect(() => {
    if (!active) {
      cursor.current ??= activityCursor(snapshot);
      return;
    }
    if (cursor.current) {
      const items = activityAfter(snapshot, cursor.current);
      setSummary(describe(items, true));
      cursor.current = null;
    } else if (tail?.id !== lastTail.current) {
      if (tail?.kind === 'turn') {
        const items = snapshot.timeline.filter(item => 'turnId' in item && item.turnId === tail.turnId);
        setSummary(describe(items, false));
      } else if (tail?.kind === 'message' && tail.role === 'user') setSummary(null);
    }
    lastTail.current = tail?.id;
  }, [active, tail?.id, tail?.kind]);

  if (!active || !summary) return null;
  return <div className={styles.activitySummary} data-activity-summary={summary.sinceAway ? 'away' : 'turn'}>
    <button type="button" disabled={!summary.first} title={t('sessions.readGo')}
      onClick={() => summary.first && onLocate(summary.first)}>
      <Icon name="clock" size={13} />
      <strong>{t(summary.sinceAway ? 'sessions.readChanges' : 'sessions.readSummary')}</strong>
      {waiting && <span>{t('sessions.readBlocked')}</span>}
      {summary.sinceAway && !!summary.replies && <span>{t('sessions.readReplies')} {summary.replies}</span>}
      {!!summary.files.length && <span title={summary.files.join('\n')}>{t('sessions.readFiles')} {summary.files.length}</span>}
      {!!summary.commands && <span>{t('sessions.readCommands')} {summary.commands}</span>}
    </button>
    <VerificationSummary snapshot={snapshot} scope={summary.scope} onLocate={onLocate} />
    {!!summary.files.length && <button type="button" onClick={onReview}>{zh ? '审阅' : 'Review'}</button>}
    {onVerify && !waiting && <button type="button" onClick={onVerify}
      title={zh ? '在草稿中准备验证请求' : 'Draft a verification request'}>{zh ? '验证草稿' : 'Draft checks'}</button>}
    {onGit && !!summary.files.length && <button type="button" onClick={onGit}>Git</button>}
    {summary.error && <button type="button" data-summary-error="" title={t('sessions.readErrorJump')}
      onClick={() => summary.error && onLocate(summary.error)}>
      <Icon name="alert" size={13} />{t('sessions.readErrors')} {summary.failures}
    </button>}
    <button type="button" aria-label={t('sessions.readClose')} onClick={() => setSummary(null)}><Icon name="close" size={13} /></button>
  </div>;
}
