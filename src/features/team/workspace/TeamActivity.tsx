import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import { Button } from '../../../components/ui';
import type { TaskReference, TeamActivityItem, TeamMemberRecord } from '../../../types/team';
import { isValidTimestamp, relativeTime } from '../../home/relativeTime';
import { activityKey, messageExcerpt, messageLabel } from './workspaceModel';
import styles from '../TeamWorkspace.module.css';

type EntryProps = {
  item: TeamActivityItem;
  members: ReadonlyMap<string, TeamMemberRecord>;
  opened: boolean;
  onToggle: () => void;
  onOpenTask: (id: string) => void;
};

function Entry({ item, members, opened, onToggle, onOpenTask }: EntryProps) {
  const { t, i18n } = useTranslation();
  const message = item.kind === 'message' ? item.message : null;
  const label = message && messageLabel(message);
  const fromId = item.kind === 'message' ? item.message.fromMemberId : item.memberId;
  const from = fromId ? members.get(fromId) : undefined;
  // Without a sender it was written here: by Cliora when the message is one of its own kinds, else by the user.
  const who = from?.name ?? (fromId ? t('sessions.teamFormerMember') : message && !label ? t('sessions.teamYou') : 'Cliora');
  const to = message && (message.toMemberId ? members.get(message.toMemberId)?.name ?? t('sessions.teamFormerMember') : t('sessions.teamMailboxBroadcast'));
  const task: TaskReference | null = item.task;
  // The subject a message gets when none was typed, in whichever language it was sent.
  const untitled = (subject: string) => ['zh', 'en'].some((language) => i18n.getFixedT(language)('sessions.teamMailboxDefaultSubject') === subject);
  const headline = message
    ? label ? t(`sessions.teamMessage_${label}`) : untitled(message.subject) ? '' : message.subject
    : t(item.kind === 'task_started' ? 'sessions.teamTaskStarted' : 'sessions.teamTaskFinished');
  const text = item.kind === 'message' ? item.message.body : item.kind === 'task_completed' ? item.summary : '';
  // The words of Cliora's own messages are for the agent. They stay closed, however short.
  const excerpt = label ? '' : messageExcerpt(text);
  const shown = opened || excerpt === null ? text : excerpt;
  const validTime = isValidTimestamp(item.at);
  const timeText = validTime ? relativeTime(item.at, i18n.language, 'short') : '';

  return <li className={styles.entry} data-team-activity={item.kind} data-team-mail-item={message?.id} data-message-kind={message?.kind}>
    <span className={styles.entryIcon} aria-hidden="true">{from ? <ToolIcon toolId={from.toolId} size={16} /> : <Icon name={who === 'Cliora' ? 'leaf' : 'user'} size={15} />}</span>
    <div className={styles.entryBody}>
      <p className={styles.entryHead}>
        <strong>{who}</strong>{to && <span> → {to}</span>}
        {validTime && timeText && <time dateTime={new Date(item.at).toISOString()} title={new Date(item.at).toLocaleString(i18n.language)}>{timeText}</time>}
        {message && !label && message.deliveryState !== 'read' && <span className={styles.quiet}>{t(`sessions.teamDelivery_${message.deliveryState}`)}</span>}
      </p>
      {(headline || task) && <p className={styles.entryLine}>
        {headline}{headline && task && (message && !label ? ' · ' : ' ')}
        {task && <button type="button" className={styles.link} onClick={() => onOpenTask(task.id)}>{task.title}</button>}
      </p>}
      {shown && <p className={styles.prose} data-team-message-text="">{shown}</p>}
      {text && excerpt !== null && <button type="button" className={styles.more} data-team-message-toggle="" aria-expanded={opened} onClick={onToggle}>
        {t(opened ? 'sessions.teamMessageLess' : label ? 'sessions.teamMessageOpen' : 'sessions.teamMessageMore')}
      </button>}
    </div>
  </li>;
}

export function TeamFeed({ items, more, busy, members, opened, onToggle, onMore, onOpenTask }: {
  items: readonly TeamActivityItem[];
  more: boolean;
  busy: boolean;
  members: ReadonlyMap<string, TeamMemberRecord>;
  opened: readonly string[];
  onToggle: (key: string) => void;
  onMore: () => void;
  onOpenTask: (id: string) => void;
}) {
  const { t } = useTranslation();
  if (!items.length) return <p className={styles.note}>{t('sessions.teamFeedEmpty')}</p>;
  return <>
    <ul className={styles.feed} data-team-feed="" aria-busy={busy}>
      {items.map((item) => {
        const key = activityKey(item);
        return <Entry key={key} item={item} members={members} opened={opened.includes(key)} onToggle={() => onToggle(key)} onOpenTask={onOpenTask} />;
      })}
    </ul>
    {more && <Button size="sm" variant="ghost" loading={busy} data-team-feed-more="" onClick={onMore}>{t('sessions.teamFeedMore')}</Button>}
  </>;
}
